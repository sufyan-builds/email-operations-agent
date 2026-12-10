/**
 * Local API client for the Hazel MailOps localhost server.
 * Always attaches X-MailOps-Request: 1 on state-changing POST requests.
 */

export async function apiGet(path) {
  const res = await fetch(path, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Request failed (${res.status})`);
    err.code = data?.error?.code || 'HTTP_ERROR';
    err.status = res.status;
    err.details = data?.error?.details;
    throw err;
  }
  return data;
}

export async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-MailOps-Request': '1',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Request failed (${res.status})`);
    err.code = data?.error?.code || 'HTTP_ERROR';
    err.status = res.status;
    err.details = data?.error?.details;
    throw err;
  }
  return data;
}
