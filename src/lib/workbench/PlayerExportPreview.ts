import { PortablePlayerPackager } from '../project/PortablePlayerPackager.ts'

/** Runs the verified package in its own canvas without installing a server or writing files. */
export async function show_player_export_preview (bytes: Uint8Array): Promise<void> {
  const contents = await PortablePlayerPackager.load_package(bytes)
  const files = new Map<string, string | Uint8Array>([
    ['runtime-config.json', JSON.stringify(contents.config)],
    ['project.m2m.json', JSON.stringify(contents.project)],
    ['replay-inputs.json', JSON.stringify(contents.recordedInputs)]
  ])
  for (const [path, asset] of contents.assets) files.set(`assets/${path}`, asset)

  const dialog = document.createElement('dialog')
  dialog.className = 'm2m-wb-dialog m2m-wb-player-preview'
  dialog.setAttribute('aria-label', 'Playable export preview')
  const form = document.createElement('form')
  form.method = 'dialog'
  const close = document.createElement('button')
  close.className = 'm2m-wb-btn'
  close.textContent = 'Close Preview'
  close.autofocus = true
  form.append(close)
  const frame = document.createElement('iframe')
  frame.title = 'Exported RigSmith player'
  frame.sandbox.add('allow-scripts')

  const events = new AbortController()
  const opener = document.activeElement
  window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow) return
    if (event.data === 'rigsmith-player-ready') frame.contentWindow?.postMessage(files, '*')
    if (event.data === 'rigsmith-player-close') dialog.close()
  }, { signal: events.signal })
  dialog.addEventListener('close', () => {
    events.abort()
    dialog.remove()
    if (opener instanceof HTMLElement) opener.focus()
  }, { once: true })

  const bootstrap = `{
    const files = await new Promise((resolve) => {
      window.addEventListener('message', function receive(event) {
        if (event.source !== parent || !(event.data instanceof Map)) return;
        window.removeEventListener('message', receive);
        resolve(event.data);
      });
      parent.postMessage('rigsmith-player-ready', '*');
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') parent.postMessage('rigsmith-player-close', '*');
    });
    const base = new URL('.', document.baseURI);
    const localFetch = window.fetch.bind(window);
    window.fetch = async (request) => {
      const url = new URL(typeof request === 'string' || request instanceof URL ? request : request.url, base);
      if (url.protocol === 'blob:' || url.protocol === 'data:') return localFetch(request);
      const key = url.origin === base.origin && url.pathname.startsWith(base.pathname)
        ? decodeURIComponent(url.pathname.slice(base.pathname.length)) : '';
      const entry = files.get(key);
      return entry === undefined ? new Response(null, { status: 404 }) : new Response(entry);
    };
  }`
  const script = `${bootstrap}\n${contents.playerRuntimeScript}`.replace(/<\/script/gi, '<\\/script')
  frame.srcdoc = contents.indexHtml.replace('<script type="module" src="./player-runtime.js"></script>',
    () => `<script type="module">${script}</script>`)
  dialog.append(form, frame)
  document.body.append(dialog)
  dialog.showModal()
}
