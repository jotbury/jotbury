const FAILURE_EXPLANATIONS: Record<string, string> = {
  not_configured: 'Email is not configured (MAIL_HOST or PUBLIC_BASE_URL is missing).',
  rate_limited: 'Email rate limit reached. Try again later.',
  timeout: 'The mail server timed out before accepting the message.',
  ETIMEDOUT: 'The mail server timed out before accepting the message.',
  ECONNREFUSED: 'Could not connect to the mail relay (not running or wrong port).',
  ENOTFOUND: 'Could not resolve the mail host name (DNS lookup failed).',
  EAI_AGAIN: 'Could not resolve the mail host name (DNS lookup failed).',
  EAUTH: 'Mail server refused the login credentials or sender address.',
  EENVELOPE: 'Mail server refused the login credentials or sender address.',
  ETLS: 'TLS connection to the mail server failed.',
  ESOCKET: 'Could not connect to the mail relay (not running, wrong port, or the connection dropped).',
  ECONNECTION: 'Could not connect to the mail relay (not running, wrong port, or the connection dropped).',
  ECONNRESET: 'The mail relay closed the connection unexpectedly.',
  send_failed: 'Failed to send email. Check the server logs for details.',
};

const GENERIC_FAILURE_EXPLANATION = FAILURE_EXPLANATIONS.send_failed;

/** Map a mail failure reason or safe error code to a fixed plain-words explanation (never echoes input). */
export function explainMailFailure(reason: string): string {
  if (typeof reason === 'string' && Object.hasOwn(FAILURE_EXPLANATIONS, reason)) {
    return FAILURE_EXPLANATIONS[reason];
  }
  return GENERIC_FAILURE_EXPLANATION;
}
