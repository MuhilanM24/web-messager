// Handle only our own notifications. Keep navigation inside the current site scope.
self.addEventListener('notificationclick', event => {
  const id = event.notification.data?.messengerId;
  if (typeof id !== 'string') return;
  event.stopImmediatePropagation();
  event.notification.close();
  const target = new URL('notifications.html', self.registration.scope);
  if (/^[a-f0-9]{64}$/.test(id)) target.searchParams.set('open', id);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => client.url === target.href);
    if (existing) return existing.focus();
    return self.clients.openWindow(target.href);
  })());
});

importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyAFKOgNZgaIZ9q09VvmKJrnEWys7ancSEE",
  authDomain: "web-messager-533ae.firebaseapp.com",
  projectId: "web-messager-533ae",
  storageBucket: "web-messager-533ae.firebasestorage.app",
  messagingSenderId: "466370688536",
  appId: "1:466370688536:web:90e63387db2e4b697ff56d"
});

function display(data) {
  const options = {
    body: data.body, tag: data.tag,
    data: { messengerId: data.notificationId || '' }
  };
  if (data.sound === 'false') options.silent = true;
  else options.vibrate = data.vibrate === 'false' ? [] : [200, 100, 200];
  return self.registration.showNotification(data.title, options);
}

firebase.messaging().onBackgroundMessage(payload => {
  // Firebase already displays notification payloads, e.g. from the Firebase console.
  if (!payload.notification && payload.data?.title) return display(payload.data);
});

self.addEventListener('message', event => {
  if (event.data?.type === 'show-push') event.waitUntil(display(event.data.data));
});
