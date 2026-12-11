// Asks the browser to show the page fullscreen. Browsers only allow this
// inside a user gesture, so it is called from the start-screen tap.
//
// Where it works: desktop browsers, Android, iPad (Safari 16.4+ unprefixed,
// older iPadOS through the webkit-prefixed call). iPhone has no element
// fullscreen at all (only <video>), so `fullscreenEnabled` is false there
// and this does nothing; adding the page to the home screen (manifest +
// apple-mobile-web-app tags in index.html) is the closest an iPhone gets.
//
// A refusal is silent: the piece simply stays windowed.
export function enterFullscreen() {
  const doc = document;
  if (doc.fullscreenElement || doc.webkitFullscreenElement) return;
  const el = doc.documentElement;
  try {
    if (doc.fullscreenEnabled && el.requestFullscreen) {
      el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    } else if (doc.webkitFullscreenEnabled && el.webkitRequestFullscreen) {
      el.webkitRequestFullscreen();
    }
  } catch {
    /* refused: stay windowed */
  }
}
