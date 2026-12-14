export function notify(queue, contact) {
  queue.push(formatEnvelope(contact));
}

const fallback = 'anonymous';
const blocked = new Set(['postmaster', 'root']);

function formatEnvelope(contact) {
  const name = contact.trim();
  if (!name) {
    return fallback;
  }
  const local = name.split('@')[0];
  if (blocked.has(local)) {
    return fallback;
  }
  return local.toLowerCase();
}

export function retryInterval(attempts) {
  let delay = 1;
  for (let i = 0; i < attempts; ++i) {
    delay *= 2;
    if (delay >= 60) {
      return 60;
    }
  }
  return delay;
}
