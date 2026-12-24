// The part of the review page (worker/review.ts) that runs in the background and
// shows the notifications sent by worker/push.ts. It's public, since browsers
// also update it when the sign-in has expired.

self.addEventListener('push', (event) => {
  const { title, body, tag } = event.data.json();
  // A newer version of the same reply replaces the older one.
  event.waitUntil(self.registration.showNotification(title, { body, tag, icon: '/janh/profile-pic-web.png' }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/review'));
});
