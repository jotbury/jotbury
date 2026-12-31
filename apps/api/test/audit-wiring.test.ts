// Jotbury — Stream S9: end-to-end audit wiring, strict transaction rollback,
// content-update throttling, activity filters/pagination, and CSV export tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { audit, AUDIT_ACTIONS } from '../src/audit.ts';
import { sanitizeCsvCell } from '../src/routes/audit.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  workspaceId: string;
}

interface AuditDbRow {
  id: string;
  workspace_id: string | null;
  actor_user_id: string | null;
  actor_kind: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  request_id: string | null;
  meta: Record<string, unknown>;
  created_at: Date;
}

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

const BOUNDARY = 'jotburyauditwiringboundary99';
function multipartBody(filename: string, fileBytes: Buffer): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  return Buffer.concat([head, fileBytes, tail]);
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function makeDoc(text: string): string {
  return JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });
}

async function registerActor(app: App, label: string, displayName?: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `aw-${label}-${uniq}@audit-test.example`;
  const name = displayName ?? `AW ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123!', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    name,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-audit-wiring-images-'));
const prevImageDir = process.env.IMAGE_DIR;

let app: App;
let superC: pg.Client;
let PNG_BYTES: Buffer;

let owner: Actor;
let admin: Actor;
let editor: Actor;
let commenter: Actor;
let viewer: Actor;
let outsider: Actor;

async function auditRowsFor(
  workspaceId: string,
  action: string,
  since: Date,
  targetId?: string,
): Promise<AuditDbRow[]> {
  if (targetId !== undefined) {
    const r = await superC.query<AuditDbRow>(
      `SELECT * FROM audit_log
        WHERE workspace_id = $1 AND action = $2 AND target_id = $3 AND created_at >= ($4::timestamptz AT TIME ZONE 'UTC')
        ORDER BY created_at ASC, id ASC`,
      [workspaceId, action, targetId, since],
    );
    return r.rows;
  }
  const r = await superC.query<AuditDbRow>(
    `SELECT * FROM audit_log
      WHERE workspace_id = $1 AND action = $2 AND created_at >= ($3::timestamptz AT TIME ZONE 'UTC')
      ORDER BY created_at ASC, id ASC`,
    [workspaceId, action, since],
  );
  return r.rows;
}

function assertNoSecrets(row: AuditDbRow, forbidden: string[]): void {
  const serialized = JSON.stringify(row);
  for (const secret of forbidden) {
    assert.equal(
      serialized.includes(secret),
      false,
      `audit row ${row.action} must not contain sensitive value "${secret}"`,
    );
  }
}

before(async () => {
  process.env.IMAGE_DIR = IMAGE_DIR;
  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 40, g: 90, b: 140 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();

  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner', 'Owner One');
  admin = await registerActor(app, 'admin', 'Admin One');
  editor = await registerActor(app, 'editor', 'Editor One');
  commenter = await registerActor(app, 'commenter', 'Commenter One');
  viewer = await registerActor(app, 'viewer', 'Viewer One');
  outsider = await registerActor(app, 'outsider', 'Outsider One');

  await inviteAndAccept(app, owner, owner.workspaceId, admin, 'admin');
  await inviteAndAccept(app, owner, owner.workspaceId, editor, 'editor');
  await inviteAndAccept(app, owner, owner.workspaceId, commenter, 'commenter');
  await inviteAndAccept(app, owner, owner.workspaceId, viewer, 'viewer');
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  fs.rmSync(IMAGE_DIR, { recursive: true, force: true });
  if (prevImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = prevImageDir;
});

test('page lifecycle, content throttle, image upload, share lifecycle, and version restore emit exact audit rows with no values', async () => {
  const secretTitle = `SecretTitle-${randomUUID().slice(0, 8)}`;
  const secretUpdatedTitle = `UpdatedSecretTitle-${randomUUID().slice(0, 8)}`;
  const secretBody1 = `SecretBodyAlpha-${randomUUID().slice(0, 8)}`;
  const secretBody2 = `SecretBodyBeta-${randomUUID().slice(0, 8)}`;
  const secretBody3 = `SecretBodyGamma-${randomUUID().slice(0, 8)}`;

  // 1) page.create
  const tCreate = new Date(Date.now() - 1000);
  const createRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: secretTitle },
  });
  assert.equal(createRes.statusCode, 200, createRes.body);
  const page = JSON.parse(createRes.body) as { id: string };

  const createRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_CREATE, tCreate, page.id);
  assert.equal(createRows.length, 1, 'POST /pages must emit exactly one page.create row');
  assert.equal(createRows[0].actor_user_id, owner.userId);
  assert.equal(createRows[0].target_type, 'page');
  assertNoSecrets(createRows[0], [secretTitle]);

  // 2) page.update (title + icon)
  const tUpdate = new Date(Date.now() - 1000);
  const updateRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${page.id}`,
    headers: auth(owner.token),
    payload: { title: secretUpdatedTitle, icon: '🚀' },
  });
  assert.equal(updateRes.statusCode, 200, updateRes.body);

  const updateRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_UPDATE, tUpdate, page.id);
  assert.equal(updateRows.length, 1, 'PATCH /pages/:id (title/icon) must emit exactly one page.update row');
  assert.equal(updateRows[0].actor_user_id, owner.userId);
  assert.deepEqual(updateRows[0].meta.fields, ['title', 'icon']);
  assertNoSecrets(updateRows[0], [secretUpdatedTitle, '🚀']);

  // 3) page.move (position)
  const tMove = new Date(Date.now() - 1000);
  const moveRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${page.id}`,
    headers: auth(owner.token),
    payload: { position: 'ZZ' },
  });
  assert.equal(moveRes.statusCode, 200, moveRes.body);

  const moveRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_MOVE, tMove, page.id);
  assert.equal(moveRows.length, 1, 'PATCH /pages/:id (position) must emit exactly one page.move row');
  assert.deepEqual(moveRows[0].meta.fields, ['position']);

  // 4) page.content_update + 5-minute throttle (owner)
  const tContent = new Date(Date.now() - 1000);
  const blkCreateRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: page.id, type: 'doc', content: makeDoc(secretBody1) },
  });
  assert.equal(blkCreateRes.statusCode, 200, blkCreateRes.body);
  const block = JSON.parse(blkCreateRes.body) as { id: string };

  let contentRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_CONTENT_UPDATE, tContent, page.id);
  assert.equal(contentRows.length, 1, 'first doc write must emit one page.content_update row');
  assertNoSecrets(contentRows[0], [secretBody1]);

  // Second write within 5 minutes by same user must be throttled (still 1 row).
  const blkPatch1 = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(owner.token),
    payload: { content: makeDoc(secretBody2) },
  });
  assert.equal(blkPatch1.statusCode, 200, blkPatch1.body);
  contentRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_CONTENT_UPDATE, tContent, page.id);
  assert.equal(contentRows.length, 1, 'rapid doc edit within 5m must be throttled');

  // Backdate the audit row by 6 minutes -> next write emits a 2nd row.
  await superC.query(
    `UPDATE audit_log SET created_at = now() - interval '6 minutes' WHERE id = $1`,
    [contentRows[0].id],
  );
  const blkPatch2 = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(owner.token),
    payload: { content: makeDoc(secretBody3) },
  });
  assert.equal(blkPatch2.statusCode, 200, blkPatch2.body);
  const afterBackdate = await superC.query<AuditDbRow>(
    `SELECT * FROM audit_log WHERE workspace_id = $1 AND action = $2 AND target_id = $3`,
    [owner.workspaceId, AUDIT_ACTIONS.PAGE_CONTENT_UPDATE, page.id],
  );
  assert.equal(afterBackdate.rows.length, 2, 'doc edit after 5m window must emit a new page.content_update row');
  for (const r of afterBackdate.rows) {
    assertNoSecrets(r, [secretBody1, secretBody2, secretBody3]);
  }

  // Editor throttle check (non-admin cannot SELECT audit_log under RLS, must still throttle via page_versions).
  const tEdContent = new Date(Date.now() - 1000);
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/blocks/${block.id}`,
        headers: auth(editor.token),
        payload: { content: makeDoc('Editor pass 1') },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/blocks/${block.id}`,
        headers: auth(editor.token),
        payload: { content: makeDoc('Editor pass 2') },
      })
    ).statusCode,
    200,
  );
  const edContentRows = (
    await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_CONTENT_UPDATE, tEdContent, page.id)
  ).filter((r) => r.actor_user_id === editor.userId);
  assert.equal(edContentRows.length, 1, 'editor rapid doc edits within 5m must also be throttled');

  // 5) image.upload
  const tImg = new Date(Date.now() - 1000);
  const imgRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/images`,
    headers: {
      ...auth(editor.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('upload.png', PNG_BYTES),
  });
  assert.equal(imgRes.statusCode, 200, imgRes.body);
  const img = JSON.parse(imgRes.body) as { id: string };

  const imgRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.IMAGE_UPLOAD, tImg, img.id);
  assert.equal(imgRows.length, 1, 'POST /pages/:pageId/images must emit exactly one image.upload row');
  assert.equal(imgRows[0].actor_user_id, editor.userId);
  assert.equal(imgRows[0].target_type, 'image');

  // 6) share.create, share.permission_change, share.revoke (never log token)
  const tShare = new Date(Date.now() - 1000);
  const shareCreate = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/share`,
    headers: auth(owner.token),
    payload: { permission: 'view' },
  });
  assert.equal(shareCreate.statusCode, 200, shareCreate.body);
  const { token: shareToken } = JSON.parse(shareCreate.body) as { token: string };

  const shareCreateRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.SHARE_CREATE, tShare, page.id);
  assert.equal(shareCreateRows.length, 1, 'POST /pages/:id/share must emit one share.create row');
  assert.equal(shareCreateRows[0].meta.permission, 'view');
  assertNoSecrets(shareCreateRows[0], [shareToken]);

  const sharePerm = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(sharePerm.statusCode, 200, sharePerm.body);

  const sharePermRows = await auditRowsFor(
    owner.workspaceId,
    AUDIT_ACTIONS.SHARE_PERMISSION_CHANGE,
    tShare,
    page.id,
  );
  assert.equal(sharePermRows.length, 1, 'changing share permission must emit one share.permission_change row');
  assert.equal(sharePermRows[0].meta.fromPermission, 'view');
  assert.equal(sharePermRows[0].meta.toPermission, 'edit');
  assertNoSecrets(sharePermRows[0], [shareToken]);

  const shareRevoke = await app.inject({
    method: 'DELETE',
    url: `/pages/${page.id}/share`,
    headers: auth(owner.token),
  });
  assert.equal(shareRevoke.statusCode, 200, shareRevoke.body);

  const shareRevokeRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.SHARE_REVOKE, tShare, page.id);
  assert.equal(shareRevokeRows.length, 1, 'DELETE /pages/:id/share must emit one share.revoke row');
  assertNoSecrets(shareRevokeRows[0], [shareToken]);

  // 7) version.restore
  const versionsRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions`,
    headers: auth(owner.token),
  });
  assert.equal(versionsRes.statusCode, 200);
  const versions = (JSON.parse(versionsRes.body) as { items: Array<{ id: string }> }).items;
  assert.ok(versions.length > 0);
  const tRestoreVer = new Date(Date.now() - 1000);
  const verRestoreRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/versions/${versions[0].id}/restore`,
    headers: auth(owner.token),
  });
  assert.equal(verRestoreRes.statusCode, 200, verRestoreRes.body);
  const verRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.VERSION_RESTORE, tRestoreVer, page.id);
  assert.equal(verRows.length, 1, 'version restore must emit one version.restore row');
  assert.equal(verRows[0].meta.versionId, versions[0].id);

  // 8) page.delete (trash), page.restore, page.delete_permanent
  const tTrash = new Date(Date.now() - 1000);
  const trashRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${page.id}`,
    headers: auth(owner.token),
  });
  assert.equal(trashRes.statusCode, 200, trashRes.body);
  const trashRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_DELETE, tTrash, page.id);
  assert.equal(trashRows.length, 1, 'DELETE /pages/:id must emit one page.delete row');

  const tRestoreTrash = new Date(Date.now() - 1000);
  const restoreTrashRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/restore-from-trash`,
    headers: auth(owner.token),
  });
  assert.equal(restoreTrashRes.statusCode, 200, restoreTrashRes.body);
  const restoreTrashRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_RESTORE, tRestoreTrash, page.id);
  assert.equal(restoreTrashRows.length, 1, 'restore-from-trash must emit one page.restore row');

  // Trash again then permanently delete
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/pages/${page.id}`, headers: auth(owner.token) })).statusCode,
    200,
  );
  const tPermDel = new Date(Date.now() - 1000);
  const permDelRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${page.id}/permanent`,
    headers: auth(admin.token),
  });
  assert.equal(permDelRes.statusCode, 200, permDelRes.body);
  const permDelRows = await auditRowsFor(
    owner.workspaceId,
    AUDIT_ACTIONS.PAGE_DELETE_PERMANENT,
    tPermDel,
    page.id,
  );
  assert.equal(permDelRows.length, 1, 'permanent delete must emit one page.delete_permanent row');
  assert.equal(permDelRows[0].actor_user_id, admin.userId);
});

test('teamspace CRUD, member change, page.move_space, invites (domain only), and member role/remove/leave emit exact audit rows', async () => {
  // 1) teamspace.create, teamspace.update, teamspace.member_change, page.move_space, teamspace.delete
  const secretTsName = `SecretSpace-${randomUUID().slice(0, 8)}`;
  const secretTsRenamed = `RenamedSpace-${randomUUID().slice(0, 8)}`;
  const tTs = new Date(Date.now() - 1000);

  const tsCreate = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/teamspaces`,
    headers: auth(owner.token),
    payload: { name: secretTsName, defaultRole: 'editor' },
  });
  assert.equal(tsCreate.statusCode, 200, tsCreate.body);
  const ts = JSON.parse(tsCreate.body) as { id: string };

  const tsCreateRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.TEAMSPACE_CREATE, tTs, ts.id);
  assert.equal(tsCreateRows.length, 1);
  assertNoSecrets(tsCreateRows[0], [secretTsName]);

  const tsUpdate = await app.inject({
    method: 'PATCH',
    url: `/teamspaces/${ts.id}`,
    headers: auth(owner.token),
    payload: { name: secretTsRenamed },
  });
  assert.equal(tsUpdate.statusCode, 200, tsUpdate.body);

  const tsUpdateRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.TEAMSPACE_UPDATE, tTs, ts.id);
  assert.equal(tsUpdateRows.length, 1);
  assert.deepEqual(tsUpdateRows[0].meta.fields, ['name']);
  assertNoSecrets(tsUpdateRows[0], [secretTsRenamed]);

  const tsAddMember = await app.inject({
    method: 'POST',
    url: `/teamspaces/${ts.id}/members`,
    headers: auth(owner.token),
    payload: { userId: editor.userId, role: 'editor' },
  });
  assert.equal(tsAddMember.statusCode, 200, tsAddMember.body);

  const tsRmMember = await app.inject({
    method: 'DELETE',
    url: `/teamspaces/${ts.id}/members/${editor.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(tsRmMember.statusCode, 200, tsRmMember.body);

  const tsMemRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.TEAMSPACE_MEMBER_CHANGE, tTs, ts.id);
  assert.equal(tsMemRows.length, 2, 'upsert + remove teamspace member must emit 2 teamspace.member_change rows');

  // page.move_space
  const pRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'MoveSpaceTarget' },
  });
  assert.equal(pRes.statusCode, 200);
  const page = JSON.parse(pRes.body) as { id: string };

  const moveSpace = await app.inject({
    method: 'PATCH',
    url: `/pages/${page.id}/move-space`,
    headers: auth(owner.token),
    payload: { visibility: 'teamspace', teamspaceId: ts.id },
  });
  assert.equal(moveSpace.statusCode, 200, moveSpace.body);
  const moveSpaceRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.PAGE_MOVE_SPACE, tTs, page.id);
  assert.equal(moveSpaceRows.length, 1);

  // Move back to workspace so teamspace is empty and can be deleted
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/pages/${page.id}/move-space`,
        headers: auth(owner.token),
        payload: { visibility: 'workspace' },
      })
    ).statusCode,
    200,
  );
  const tsDel = await app.inject({
    method: 'DELETE',
    url: `/teamspaces/${ts.id}`,
    headers: auth(owner.token),
  });
  assert.equal(tsDel.statusCode, 200, tsDel.body);
  const tsDelRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.TEAMSPACE_DELETE, tTs, ts.id);
  assert.equal(tsDelRows.length, 1);

  // 2) invite.create, invite.resend, invite.revoke (domain only, never full email or token)
  const inviteeEmail = `secretperson-${randomUUID().slice(0, 6)}@corp-domain.example`;
  const tInv = new Date(Date.now() - 1000);
  const invCreate = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: inviteeEmail, role: 'editor' },
  });
  assert.equal(invCreate.statusCode, 200, invCreate.body);
  const inv = JSON.parse(invCreate.body) as { id: string; token: string };
  inv.token = await mailedInviteToken(inv);

  const invCreateRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.INVITE_CREATE, tInv, inv.id);
  assert.equal(invCreateRows.length, 1);
  assert.equal(invCreateRows[0].meta.emailDomain, 'corp-domain.example');
  assertNoSecrets(invCreateRows[0], [inviteeEmail, inv.token]);

  const invResend = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites/${inv.id}/resend`,
    headers: auth(owner.token),
  });
  assert.equal(invResend.statusCode, 200, invResend.body);
  const invResendRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.INVITE_RESEND, tInv, inv.id);
  assert.equal(invResendRows.length, 1);
  assert.equal(invResendRows[0].meta.emailDomain, 'corp-domain.example');
  assertNoSecrets(invResendRows[0], [inviteeEmail, inv.token]);

  const invRevoke = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/invites/${inv.id}`,
    headers: auth(owner.token),
  });
  assert.equal(invRevoke.statusCode, 200, invRevoke.body);
  const invRevokeRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.INVITE_REVOKE, tInv, inv.id);
  assert.equal(invRevokeRows.length, 1);
  assert.equal(invRevokeRows[0].meta.emailDomain, 'corp-domain.example');
  assertNoSecrets(invRevokeRows[0], [inviteeEmail, inv.token]);

  // 3) invite.accept, member.role.change, member.remove, member.leave
  const temp1 = await registerActor(app, 'temp1');
  const temp2 = await registerActor(app, 'temp2');

  const tAccept = new Date(Date.now() - 1000);
  await inviteAndAccept(app, owner, owner.workspaceId, temp1, 'viewer');
  const acceptRows = (
    await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.INVITE_ACCEPT, tAccept)
  ).filter((r) => r.actor_user_id === temp1.userId);
  assert.equal(acceptRows.length, 1);

  const tRole = new Date(Date.now() - 1000);
  const roleRes = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}/members/${temp1.userId}`,
    headers: auth(owner.token),
    payload: { role: 'editor' },
  });
  assert.equal(roleRes.statusCode, 200, roleRes.body);
  const roleRows = await auditRowsFor(
    owner.workspaceId,
    AUDIT_ACTIONS.MEMBER_ROLE_CHANGE,
    tRole,
    temp1.userId,
  );
  assert.equal(roleRows.length, 1);
  assert.equal(roleRows[0].meta.fromRole, 'viewer');
  assert.equal(roleRows[0].meta.toRole, 'editor');

  const tRemove = new Date(Date.now() - 1000);
  const rmRes = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/members/${temp1.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(rmRes.statusCode, 200, rmRes.body);
  const rmRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.MEMBER_REMOVE, tRemove, temp1.userId);
  assert.equal(rmRows.length, 1);

  await inviteAndAccept(app, owner, owner.workspaceId, temp2, 'viewer');
  const tLeave = new Date(Date.now() - 1000);
  const leaveRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/leave`,
    headers: auth(temp2.token),
  });
  assert.equal(leaveRes.statusCode, 200, leaveRes.body);
  const leaveRows = await auditRowsFor(owner.workspaceId, AUDIT_ACTIONS.MEMBER_LEAVE, tLeave, temp2.userId);
  assert.equal(leaveRows.length, 1);
  assert.equal(leaveRows[0].actor_user_id, temp2.userId);
});

test('failed/rolled-back transactions and refused viewer/commenter mutations leave NO audit row', async () => {
  // 1) Forced rollback inside the same transaction leaves NO audit row.
  const rolledBackReqId = `rollback-${randomUUID().slice(0, 12)}`;
  await assert.rejects(
    () =>
      withIdentity(owner.userId, async (tx) => {
        await audit(
          {
            workspaceId: owner.workspaceId,
            actorUserId: owner.userId,
            action: AUDIT_ACTIONS.PAGE_CREATE,
            targetType: 'page',
            targetId: randomUUID(),
            requestId: rolledBackReqId,
          },
          tx,
          { strict: true },
        );
        throw new Error('simulated rollback');
      }),
    /simulated rollback/,
  );
  const rolledBackRows = await superC.query<AuditDbRow>(
    `SELECT * FROM audit_log WHERE request_id = $1`,
    [rolledBackReqId],
  );
  assert.equal(rolledBackRows.rows.length, 0, 'rolled-back transaction must leave zero audit rows');

  // 2) Refused viewer & commenter actions leave NO audit rows.
  const seedPage = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(owner.token),
        payload: { workspaceId: owner.workspaceId, title: 'Guarded Page' },
      })
    ).body,
  ) as { id: string };

  const tRefused = new Date();
  for (const deniedActor of [viewer, commenter]) {
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/pages',
          headers: auth(deniedActor.token),
          payload: { workspaceId: owner.workspaceId, title: 'Denied' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/pages/${seedPage.id}`,
          headers: auth(deniedActor.token),
          payload: { title: 'Denied Edit' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'DELETE',
          url: `/pages/${seedPage.id}`,
          headers: auth(deniedActor.token),
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/pages/${seedPage.id}/share`,
          headers: auth(deniedActor.token),
          payload: { permission: 'view' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/workspaces/${owner.workspaceId}/invites`,
          headers: auth(deniedActor.token),
          payload: { email: 'blocked@example.com', role: 'viewer' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/workspaces/${owner.workspaceId}/teamspaces`,
          headers: auth(deniedActor.token),
          payload: { name: 'Blocked Space' },
        })
      ).statusCode,
      403,
    );
  }

  const deniedRows = await superC.query<AuditDbRow>(
    `SELECT * FROM audit_log
      WHERE workspace_id = $1
        AND actor_user_id IN ($2, $3)
        AND created_at >= ($4::timestamptz AT TIME ZONE 'UTC')`,
    [owner.workspaceId, viewer.userId, commenter.userId, tRefused],
  );
  assert.equal(deniedRows.rows.length, 0, 'refused viewer/commenter actions must leave zero audit rows');
});

test('GET /workspaces/:id/audit filters, cursor pagination, validation, and cross-workspace isolation', async () => {
  // Seed an event in outsider's workspace to verify cross-workspace isolation.
  const outPage = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(outsider.token),
    payload: { workspaceId: outsider.workspaceId, title: 'Outsider Page' },
  });
  assert.equal(outPage.statusCode, 200);

  // Filter by targetType=teamspace and actor=owner
  const filtered = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/audit?targetType=teamspace&actor=${owner.userId}&limit=50`,
    headers: auth(owner.token),
  });
  assert.equal(filtered.statusCode, 200, filtered.body);
  const fBody = JSON.parse(filtered.body) as {
    items: Array<{ id: string; workspaceId: string; targetType: string; actorUserId: string; actorName: string | null }>;
    nextCursor: string | null;
  };
  assert.ok(fBody.items.length >= 1);
  for (const item of fBody.items) {
    assert.equal(item.workspaceId, owner.workspaceId);
    assert.equal(item.targetType, 'teamspace');
    assert.equal(item.actorUserId, owner.userId);
    assert.equal(item.actorName, owner.name);
  }

  // Filter by future `from` returns 0 items; invalid `from` returns 400
  const futureIso = new Date(Date.now() + 3_600_000).toISOString();
  const futureRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/audit?from=${encodeURIComponent(futureIso)}`,
    headers: auth(owner.token),
  });
  assert.equal(futureRes.statusCode, 200);
  assert.equal((JSON.parse(futureRes.body) as { items: unknown[] }).items.length, 0);

  const badDate = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/audit?from=not-a-date`,
    headers: auth(owner.token),
  });
  assert.equal(badDate.statusCode, 400);

  const badLimit = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/audit?limit=201`,
    headers: auth(owner.token),
  });
  assert.equal(badLimit.statusCode, 400);

  // Cursor pagination: walk 3 pages of limit=2 with no duplicate IDs and strictly newest-first
  const seenIds = new Set<string>();
  let cursor: string | null = null;
  let prevTime = Number.POSITIVE_INFINITY;
  for (let pageIdx = 0; pageIdx < 3; pageIdx++) {
    const qs: string = cursor ? `limit=2&cursor=${encodeURIComponent(cursor)}` : 'limit=2';
    const res: Awaited<ReturnType<typeof app.inject>> = await app.inject({
      method: 'GET',
      url: `/workspaces/${owner.workspaceId}/audit?${qs}`,
      headers: auth(owner.token),
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body) as {
      items: Array<{ id: string; createdAt: string; workspaceId: string }>;
      nextCursor: string | null;
    };
    assert.equal(body.items.length, 2);
    for (const row of body.items) {
      assert.equal(row.workspaceId, owner.workspaceId);
      assert.equal(seenIds.has(row.id), false, 'cursor pagination must not repeat rows');
      seenIds.add(row.id);
      const ts = Date.parse(row.createdAt);
      assert.ok(ts <= prevTime, 'audit rows must be ordered newest first');
      prevTime = ts;
    }
    assert.ok(body.nextCursor, 'expected nextCursor when more rows exist');
    cursor = body.nextCursor;
  }

  // Cross-workspace isolation: outsider gets 404 on owner's workspace
  const cross = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/audit`,
    headers: auth(outsider.token),
  });
  assert.equal(cross.statusCode, 404);
});

test('CSV export: injection prefixing, headers, owner vs admin ip column, row cap, RBAC 403/404, and 5/min rate limit', async () => {
  // 1) Unit checks on sanitizeCsvCell
  assert.equal(sanitizeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(sanitizeCsvCell('+cmd|calc'), "'+cmd|calc");
  assert.equal(sanitizeCsvCell('-2+3'), "'-2+3");
  assert.equal(sanitizeCsvCell('@SUM(1,1)'), "\"'@SUM(1,1)\"");
  assert.equal(sanitizeCsvCell('plain'), 'plain');
  assert.equal(sanitizeCsvCell('a, "b"'), '"a, ""b"""');

  // 2) Integration: create a workspace owned by a user with a formula-like display name
  const formulaOwner = await registerActor(app, 'csvowner', '=HYPERLINK("http://evil")');
  const csvAdmin = await registerActor(app, 'csvadmin', 'CSV Admin');
  const csvViewer = await registerActor(app, 'csvviewer', 'CSV Viewer');
  await inviteAndAccept(app, formulaOwner, formulaOwner.workspaceId, csvAdmin, 'admin');
  await inviteAndAccept(app, formulaOwner, formulaOwner.workspaceId, csvViewer, 'viewer');

  for (let i = 0; i < 4; i++) {
    const r = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(formulaOwner.token),
      payload: { workspaceId: formulaOwner.workspaceId, title: `CSV Page ${i}` },
    });
    assert.equal(r.statusCode, 200);
  }

  // Viewer -> 403; outsider -> 404
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/workspaces/${formulaOwner.workspaceId}/audit/export.csv`,
        headers: auth(csvViewer.token),
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/workspaces/${formulaOwner.workspaceId}/audit/export.csv`,
        headers: auth(outsider.token),
      })
    ).statusCode,
    404,
  );

  // Owner export: check headers, formula prefixing, and ip column present
  const ownerCsv = await app.inject({
    method: 'GET',
    url: `/workspaces/${formulaOwner.workspaceId}/audit/export.csv`,
    headers: auth(formulaOwner.token),
  });
  assert.equal(ownerCsv.statusCode, 200, ownerCsv.body);
  assert.match(String(ownerCsv.headers['content-type']), /^text\/csv/i);
  assert.match(String(ownerCsv.headers['content-disposition']), /^attachment;\s*filename="jotbury-audit-.*\.csv"$/);
  const ownerLines = ownerCsv.body.trim().split(/\r?\n/);
  assert.ok(ownerLines[0].includes(',ip,'), 'owner CSV header must include ip column');
  assert.ok(
    ownerLines.some((line) => line.includes("'=HYPERLINK(")),
    'formula-like actor name must be single-quote prefixed in CSV',
  );

  // Admin export: ip column must be omitted
  const adminCsv = await app.inject({
    method: 'GET',
    url: `/workspaces/${formulaOwner.workspaceId}/audit/export.csv`,
    headers: auth(csvAdmin.token),
  });
  assert.equal(adminCsv.statusCode, 200, adminCsv.body);
  const adminHeader = adminCsv.body.trim().split(/\r?\n/)[0];
  assert.equal(adminHeader.includes(',ip,'), false, 'admin CSV header must omit ip column');

  // Row cap enforcement via AUDIT_EXPORT_MAX_ROWS=2
  const prevCap = process.env.AUDIT_EXPORT_MAX_ROWS;
  process.env.AUDIT_EXPORT_MAX_ROWS = '2';
  try {
    const capped = await app.inject({
      method: 'GET',
      url: `/workspaces/${formulaOwner.workspaceId}/audit/export.csv`,
      headers: auth(formulaOwner.token),
    });
    assert.equal(capped.statusCode, 200, capped.body);
    const cappedLines = capped.body.trim().split(/\r?\n/);
    assert.equal(cappedLines.length, 3, 'capped export must contain 1 header + 2 data rows');
  } finally {
    if (prevCap === undefined) delete process.env.AUDIT_EXPORT_MAX_ROWS;
    else process.env.AUDIT_EXPORT_MAX_ROWS = prevCap;
  }

  // Per-user rate limit (5/min): formulaOwner already made 2 export calls above;
  // next 3 succeed, 6th returns 429 with Retry-After.
  for (let i = 0; i < 3; i++) {
    const okRes = await app.inject({
      method: 'GET',
      url: `/workspaces/${formulaOwner.workspaceId}/audit/export.csv`,
      headers: auth(formulaOwner.token),
    });
    assert.equal(okRes.statusCode, 200, `export call ${i + 3} must succeed`);
  }
  const limited = await app.inject({
    method: 'GET',
    url: `/workspaces/${formulaOwner.workspaceId}/audit/export.csv`,
    headers: auth(formulaOwner.token),
  });
  assert.equal(limited.statusCode, 429, '6th CSV export within 1 minute must return 429');
  assert.ok(limited.headers['retry-after'], '429 response must include Retry-After header');
});
