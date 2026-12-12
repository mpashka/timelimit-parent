// Service worker of the web console, scope /console/: shows a child request pushed by the BFF and
// brings the console forward on a tap. No fetch handler — the console works online only.
// @tag:child-request-notify

self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : {}
  event.waitUntil(self.registration.showNotification(data.title || 'Новая просьба', {
    body: data.body || '',
    tag: data.tag,
    icon: 'icon-180.png',
    lang: 'ru',
    data: { url: new URL(data.url || '#/requests', self.registration.scope).href }
  }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = event.notification.data?.url || self.registration.scope
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const tab = tabs.find((client) => client.url.startsWith(self.registration.scope))
    if (!tab) return self.clients.openWindow(url)
    // the page opens the requests panel itself (src/web/main.tsx): a navigation would reload it
    tab.postMessage({ hash: new URL(url).hash })
    return tab.focus()
  })())
})
