// What the review page (worker/review.ts) runs in the browser.

// From the Home Screen of an iPhone, links to other sites would open inside the
// app. With this prefix, which Apple doesn't document, iOS opens them in Safari.
if (navigator.standalone) {
  document.addEventListener('click', ({ target }) => {
    const link = target.closest('a');
    if (link?.protocol === 'https:' && link.origin !== location.origin) link.href = `x-safari-${link.href}`;
  });
}

// Get the latest list. Returns whether that worked.
async function refresh() {
  const res = await fetch(location.href, { redirect: 'manual' }).catch(() => null);
  if (!res || res.status >= 500) return false; // offline, or a hiccup
  if (!res.ok) return location.reload(); // to sign in again
  const latest = new DOMParser().parseFromString(await res.text(), 'text/html');
  document.querySelector('main').replaceWith(latest.querySelector('main'));
  return true;
}

// When coming back to the page, and when a notification arrives meanwhile
// (review-sw.js).
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && refresh());
navigator.serviceWorker?.addEventListener('message', refresh);

// When pulling down from the top, which iOS has in Safari but not in apps from
// the Home Screen. The page moving along with the finger is iOS's own.
if (navigator.standalone) {
  const hint = document.body.appendChild(document.createElement('div'));
  hint.id = 'pull';
  hint.hidden = true;
  let start = null;
  const pulled = ({ touches, changedTouches }) => start !== null && touches.length < 2 && changedTouches[0].clientY - start > 120;

  document.addEventListener('touchstart', ({ touches }) => {
    start = touches.length === 1 && scrollY <= 0 ? touches[0].clientY : null;
  }, { passive: true });
  document.addEventListener('touchmove', (event) => {
    if (start === null) return;
    hint.hidden = !pulled(event);
    hint.textContent = 'Let go to refresh';
  }, { passive: true });
  document.addEventListener('touchcancel', () => {
    start = null;
    hint.hidden = true;
  });
  document.addEventListener('touchend', async (event) => {
    const wanted = pulled(event);
    start = null;
    if (!wanted) return;
    hint.textContent = 'Refreshing…';
    const pause = (ms) => new Promise((done) => setTimeout(done, ms));
    const [worked] = await Promise.all([refresh(), pause(500)]); // long enough to see it
    if (!worked) {
      hint.textContent = 'Couldn’t refresh';
      await pause(2000);
    }
    hint.hidden = true;
  });
}

// The button for notifications. An iPhone only has them once the page is on the
// Home Screen, which the page says until this finds otherwise.

const box = document.getElementById('push');
const button = box.querySelector('button');
const status = box.querySelector('span');

// An expired sign-in answers with a redirect, which counts as an error here.
async function tell(method, subscription) {
  const res = await fetch('/review/push', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(subscription),
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
}

if ('serviceWorker' in navigator && 'PushManager' in window) {
  await navigator.serviceWorker.register('/review-sw.js', { scope: '/review' });
  const { pushManager } = await navigator.serviceWorker.ready;
  let subscription = await pushManager.getSubscription();

  const show = (text = '') => {
    button.textContent = subscription ? 'Turn off notifications' : 'Turn on notifications';
    button.hidden = false;
    status.textContent = text;
  };

  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (subscription) {
        await tell('DELETE', subscription);
        await subscription.unsubscribe();
        subscription = null;
      } else {
        // Asks for permission, which has to follow a tap directly.
        const wanted = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: box.dataset.key });
        try {
          await tell('POST', wanted);
        } catch (e) {
          await wanted.unsubscribe();
          throw e;
        }
        subscription = wanted;
      }
      show();
    } catch (e) {
      show(e.name === 'NotAllowedError' ? 'Notifications aren’t allowed for this page in the device’s settings.' : `That didn’t work: ${e.message}`);
    }
    button.disabled = false;
  });

  show();
  // In case the server dropped this device.
  if (subscription) await tell('POST', subscription).catch((e) => show(`Notifications may not arrive: ${e.message}`));
}
