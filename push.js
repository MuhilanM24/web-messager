// Shared by the signed-in pages. Only the Notifications page asks for permission.
(() => {
  'use strict';

  const vapidKey = 'BPV2cE31TAcPONIrU0ureplOc-rX3tkv5OxGUBIvxxxnuWL3JpyzaPLUVk6EpDCKv6UjiopP6VI9nKEIExCBLjo';
  const deviceKey = 'pushDeviceId';
  const banner = document.getElementById('permissionBanner');
  const enable = document.getElementById('enableNotifBtn');
  const test = document.getElementById('testNotifBtn');
  const status = document.getElementById('fcmStatus');
  const auth = firebase.auth();
  let messaging, worker, native, token, user, pending;
  let ready = false;
  let loggingOut = false;

  function settings() {
    try { return JSON.parse(localStorage.getItem('notifSettings')) || {}; }
    catch { return {}; }
  }

  function show(type, text, action) {
    if (!status) return;
    status.className = text ? 'fcm-status show ' + type : 'fcm-status';
    status.textContent = text;
    banner.classList.toggle('show', Boolean(action));
    enable.textContent = action || 'Enable';
    test.classList.toggle('show', ready);
  }

  function timeout(promise, seconds, message) {
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), seconds * 1000);
    });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
  }

  const bridgeReady = new Promise(resolve => {
    window.median_library_ready = () => resolve(window.median || window.gonative);
    if (window.median || window.gonative) window.median_library_ready();
  });

  function isApp() {
    return Boolean(window.median || window.gonative ||
      /\b(median|gonative)(ios|android)?\b/i.test(navigator.userAgent));
  }

  function nativeCall(method) {
    return timeout(new Promise((resolve, reject) => {
      native[method]({ callback(result) {
        if (!result || result.error) reject(new Error('Median could not complete ' + method + '.'));
        else resolve(result);
      } });
    }), method === 'requestPermission' ? 90 : 10, 'No response from Median. Check the Firebase Cloud Messaging plugin.');
  }

  const endpoint = window.MESSENGER_PUSH_URL || '';
  const configured = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/?$/i.test(endpoint);
  const install = document.getElementById('installAppBtn');
  if (install && !isApp()) window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    install.classList.add('show');
    install.onclick = async () => {
      install.classList.remove('show');
      await event.prompt();
    };
  });

  function validationError(code) {
    return Object.assign(new Error(code), {code: 'worker/' + code});
  }
  async function send(action, fields) {
    if (!configured) throw validationError('missing-url');
    const current = auth.currentUser;
    if (!current) throw validationError('sign-in');
    const idToken = await current.getIdToken();
    if (auth.currentUser?.uid !== current.uid) throw validationError('sign-in');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 17000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', credentials: 'omit', keepalive: true,
        signal: controller.signal,
        headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken},
        body: JSON.stringify({action, ...fields})
      });
      const result = await response.json();
      if (!response.ok || !result.data) {
        if (action === 'test' && result.error === 'fcm-access' && result.reason) {
          throw validationError(result.reason);
        }
        throw validationError(result.error || 'unavailable');
      }
      return result.data;
    } catch (error) {
      if (error.code?.startsWith?.('worker/')) throw error;
      throw validationError('unavailable');
    } finally { clearTimeout(timer); }
  }

  const device = (action, extra = {}) => send(action, {deviceId: localStorage.getItem(deviceKey), ...extra});

  // Even people who turn off alerts can still send events to other users.
  // A push failure must never cause a duplicate chat message.
  async function notify(action, id, chatId) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await send(action, {id, chatId});
        return true;
      } catch (error) {
        if (attempt === 0 && ['worker/unavailable','worker/event-missing'].includes(error.code)) {
          await new Promise(done => setTimeout(done, 600));
          continue;
        }
        console.warn('Message saved but notification service failed', error.code);
        return false;
      }
    }
  }

  async function sync() {
    if (!token || !user || loggingOut || auth.currentUser?.uid !== user.uid) return;
    const result = await device('register', {
      token, platform: native ? 'median' : 'web', settings: settings()
    });
    localStorage.setItem(deviceKey, result.deviceId);
    ready = true;
    show('success', native ? 'Push notifications enabled for this app.' : 'Push notifications enabled for this browser.');
  }

  async function setupApp(ask) {
    const bridge = await timeout(bridgeReady, 5, 'Enable the JavaScript Bridge in Median and rebuild the app.');
    native = bridge?.firebaseMessaging;
    if (!native?.checkPermission || !native?.register) {
      show('info', 'This Median build has no Firebase Cloud Messaging plugin. For phone alerts, open the site in Chrome, choose Add to Home screen and enable notifications there.');
      return;
    }
    const permission = await nativeCall(ask ? 'requestPermission' : 'checkPermission');
    if (!permission.granted) {
      show('info', ask ? 'Allow notifications for this app in your phone settings, then try again.' :
        '', ask ? 'Retry' : 'Enable');
      return;
    }
    if (ask) {
      token = (await nativeCall('register')).token;
    } else {
      const current = await nativeCall('getToken');
      token = current.token || (await nativeCall('register')).token;
    }
    if (!token) throw new Error('Missing native Firebase token.');
    native.enableForegroundBanners?.();
    await sync();
  }

  async function setupBrowser(ask) {
    if (!window.isSecureContext) {
      show('error', 'Open this site over HTTPS to enable browser notifications.');
      return;
    }
    if (!('Notification' in window) || !('PushManager' in window) ||
        !('serviceWorker' in navigator) || !firebase.messaging.isSupported()) {
      show('info', 'Open this link in a push-enabled browser. On iPhone or iPad, add the site to your Home Screen and open it there.');
      return;
    }
    // Keep the prompt in the button click, before any asynchronous work.
    const permission = ask ? await Notification.requestPermission() : Notification.permission;
    if (permission !== 'granted') {
      const blocked = permission === 'denied';
      show('info', blocked ? 'Allow notifications in your browser’s site settings, then reload.' :
        '', blocked ? null : 'Enable');
      return;
    }
    const script = new URL('firebase-messaging-sw.js', location.href);
    worker = await navigator.serviceWorker.register(script.href, { updateViaCache: 'none' });
    await timeout(navigator.serviceWorker.ready, 15, 'Service worker did not start.');
    if (!messaging) {
      messaging = firebase.messaging();
      messaging.onMessage(payload => {
        // FCM sends a foreground message to all open tabs on this origin.
        if (document.visibilityState === 'visible' && auth.currentUser && !loggingOut && payload.data?.title) {
          worker.active?.postMessage({ type: 'show-push', data: payload.data });
        }
      });
    }
    token = await messaging.getToken({ vapidKey, serviceWorkerRegistration: worker });
    if (!token) throw new Error('Missing browser Firebase token.');
    await sync();
  }

  function reportFailure(err) {
    if (loggingOut) return;
    const registered = ready && ['worker/fcm-access', 'worker/fcm-iam', 'worker/fcm-scope', 'worker/fcm-disabled', 'worker/fcm-send'].includes(err.code);
    ready = registered;
    console.warn(registered ? 'Test delivery failed' : 'Push registration failed', err.code || err.name);
    if (err.code?.startsWith?.('worker/')) {
      const reason = {
        'missing-url': 'Set the public Worker URL in push-config.js first.',
        'missing-worker-secret': 'The Worker needs its private Firebase service account secret.',
        'google-credentials': 'The Worker could not sign in to Google. Check the service account.',
        'sign-in': 'Please sign out and sign in again.',
        'rules-open': 'Device registration paused. Restrict direct access to pushDevices in Firestore rules.',
        'rules-check': 'The Worker could not verify Firestore permissions. Check the project and try again.',
        'firestore-access': 'Check the Worker service account’s Firestore access.',
        'firestore-quota': 'The Firestore quota has been reached. Try again later.',
        'expired-device': 'Register this device again.',
        'device-limit': 'Sign out on an old device first. This account has ten registered devices.',
        'fcm-access': 'Firebase refused the test (403). Check the Worker’s messaging role and the Firebase Cloud Messaging API.',
        'fcm-iam': 'Google denied the send permission. Check Firebase Cloud Messaging API Admin on the Worker service account.',
        'fcm-disabled': 'Google reports a disabled API. Check Firebase Cloud Messaging API (fcm.googleapis.com) in web-messager-533ae.',
        'fcm-scope': 'Google rejected the OAuth scope. Check the Worker’s firebase.messaging authorization scope.',
        'fcm-sender': 'This device token belongs to a different sender. Check sender ID 466370688536 in the app and service worker, then sign out and register again.',
        'fcm-send': 'Firebase rejected this delivery. Check the Firebase project and device token.',
        'origin': 'Use the production GitHub Pages site for this project.'
      }[err.code.slice(7)];
      show('error', reason || 'Cannot reach the notification Worker. Check push-config.js and the Worker deployment.', registered ? null : 'Retry');
    } else if (isApp()) {
      show('error', 'Check the Median JavaScript Bridge and Firebase Cloud Messaging plugin, then retry with the rebuilt app.', 'Retry');
    } else {
      show('error', 'Browser push setup failed. Check site permissions, the service worker and the Firebase web push key.', 'Retry');
    }
  }

  function start(ask = false) {
    if (!user || loggingOut || pending) return;
    if (!configured) return reportFailure(validationError('missing-url'));
    if (enable) enable.disabled = true;
    show('info', 'Checking push notifications…');
    const setup = (isApp() ? setupApp(ask) : setupBrowser(ask))
      .catch(reportFailure).finally(() => {
        if (pending === setup) pending = null;
        if (enable) enable.disabled = false;
      });
    pending = setup;
  }

  enable?.addEventListener('click', () => start(true));
  test?.addEventListener('click', async () => {
    test.disabled = true;
    try {
      await device('test');
      show('success', 'Firebase accepted the test. Check for a notification on this device.');
    } catch (err) {
      if (err.code === 'worker/test-limit') show('info', 'Wait 15 seconds between tests.');
      else reportFailure(err);
    } finally {
      test.disabled = false;
    }
  });

  async function logout() {
    if (loggingOut) return;
    loggingOut = true;
    let removed = false;
    try {
      await pending;
      if (localStorage.getItem(deviceKey)) await device('remove');
      removed = true;
    } catch { /* Also revoke the local FCM registration below. */ }
    try {
      if (native) removed = (await nativeCall('deleteToken')).success || removed;
      else if (messaging) removed = (await messaging.deleteToken()) || removed;
    } catch { /* The server can still have removed the association. */ }
    if (!removed) alert('Could not unregister push. Turn off notifications in device settings before sharing this device.');
    await auth.signOut();
    localStorage.clear();
    location.href = 'index.html';
  }

  window.MessengerPush = {
    logout, settings, notify,
    get ready() { return ready; },
    saveSettings() {
      if (!token) return;
      pending = Promise.resolve(pending).then(sync).catch(reportFailure);
      const saving = pending;
      saving.finally(() => { if (pending === saving) pending = null; });
    }
  };

  // Install the service worker even before the user chooses to receive pushes.
  if (!isApp() && window.isSecureContext && navigator.serviceWorker && needsWorker()) {
    navigator.serviceWorker.register('./firebase-messaging-sw.js', {updateViaCache: 'none'}).catch(() => {});
  }
  function needsWorker() {
    return !window.Notification || Notification.permission !== 'granted';
  }
  auth.onAuthStateChanged(current => {
    user = current;
    if (user) start();
  });
})();
