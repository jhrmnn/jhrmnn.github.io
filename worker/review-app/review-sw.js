// The part of the review page (worker/review.ts) that runs in the background and
// shows the notifications sent by worker/push.ts. It's public, since browsers
// also update it when the sign-in has expired.

self.addEventListener('push', (event) => {
  const { title, body, tag } = event.data.json();
  event.waitUntil(Promise.all([
    // A newer version of the same post replaces the older one.
    self.registration.showNotification(title, { body, tag, icon: '/janh/profile-pic-web.png' }),
    // If the page is open, have it refresh.
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((pages) => pages.forEach((page) => page.postMessage('new'))),
  ]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/review'));
});
