import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { loginViaUi, newUser, type TestUser } from '../helpers.ts';

/** A signed-in person with a workspace, talking to the API (test data) and to the app (what is tested). */
export class Desk {
  private constructor(
    readonly request: APIRequestContext,
    readonly user: TestUser,
    readonly workspaceId: string,
  ) {}

  static async open(request: APIRequestContext): Promise<Desk> {
    const user = await newUser(request);
    const res = await request.get('/api/workspaces', { headers: { authorization: `Bearer ${user.accessToken}` } });
    return new Desk(request, user, ((await res.json()) as Array<{ id: string }>)[0].id);
  }

  private get headers() {
    return { authorization: `Bearer ${this.user.accessToken}` };
  }

  async get<T>(path: string): Promise<T> {
    const res = await this.request.get(`/api${path}`, { headers: this.headers });
    expect(res.ok(), `GET ${path}: ${res.status()} ${await res.text()}`).toBeTruthy();
    return (await res.json()) as T;
  }

  async post<T = { id: string }>(path: string, data: unknown): Promise<T> {
    const res = await this.request.post(`/api${path}`, { headers: this.headers, data });
    expect(res.ok(), `POST ${path}: ${res.status()} ${await res.text()}`).toBeTruthy();
    return (await res.json()) as T;
  }

  async patch(path: string, data: unknown): Promise<void> {
    const res = await this.request.patch(`/api${path}`, { headers: this.headers, data });
    expect(res.ok(), `PATCH ${path}: ${res.status()} ${await res.text()}`).toBeTruthy();
  }

  async delete(path: string): Promise<void> {
    const res = await this.request.delete(`/api${path}`, { headers: this.headers });
    expect(res.ok(), `DELETE ${path}: ${res.status()} ${await res.text()}`).toBeTruthy();
  }

  database(name: string) {
    return this.post(`/workspaces/${this.workspaceId}/databases`, { name });
  }

  async property(databaseId: string, name: string, type: string, config?: unknown): Promise<string> {
    return (await this.post(`/databases/${databaseId}/properties`, { name, type, ...(config ? { config } : {}) })).id;
  }

  async row(databaseId: string, title: string, values: Record<string, unknown> = {}): Promise<string> {
    return (await this.post(`/databases/${databaseId}/rows`, { title, values })).id;
  }

  async view(databaseId: string, name: string, type: string, config: Record<string, unknown> = {}): Promise<string> {
    return (await this.post(`/databases/${databaseId}/views`, { name, type, config: { v: 1, ...config } })).id;
  }

  /** Add many rows with the CSV import. `columns`: header text to property id ("Name" is the title). */
  async rows(databaseId: string, columns: Record<string, string>, lines: string[][]): Promise<void> {
    const { properties } = await this.get<{ properties: Array<{ id: string; type: string }> }>(`/databases/${databaseId}`);
    const mapping = { Name: properties.find((p) => p.type === 'title')!.id, ...columns };
    const csv = [Object.keys(mapping), ...lines].map((l) => l.join(',')).join('\n');
    await this.post(`/databases/${databaseId}/import.csv`, { mapping, csv });
  }

  /** Sign in and open a database from the sidebar. */
  async openInBrowser(page: Page, name: string): Promise<void> {
    await loginViaUi(page, this.user);
    await page.locator('.sidebar .page-name', { hasText: name }).first().click();
    await expect(page.getByRole('tab').first()).toBeVisible();
  }
}

/** The titles in the rows of the open table. */
export function tableTitles(page: Page): Locator {
  return page.locator('[data-row-id] .db-cell-title');
}

/** Two frames: whatever an answer that has arrived was going to change on the screen has been painted. */
export async function painted(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

/**
 * Type a text one key at a time, each key in its own task and faster than any pause. Timers of a page run in the order they
 * are due, so however slow the machine is, the next key always comes before a pause that started with the last one is over.
 */
export async function typeFast(box: Locator, text: string): Promise<void> {
  await box.evaluate(async (el: HTMLInputElement, whole: string) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (let n = 1; n <= whole.length; n++) {
      set.call(el, whole.slice(0, n));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((next) => setTimeout(next, 1));
    }
  }, text);
}
