// Gently moves visitors from the old Firebase hostnames to compilator.fr.
// Loaded as a classic (blocking) script at the top of <head>, so on a legacy host
// we can halt the page before the app boots, show a short notice, then redirect
// to the same path. Firebase's reserved /__/auth/* pages never load this file.
(function () {
  var LEGACY_HOSTS = ['compilator-83816.web.app', 'compilator-83816.firebaseapp.com'];
  var DELAY_MS = 4000;
  if (LEGACY_HOSTS.indexOf(location.hostname) === -1) return;

  var target = 'https://compilator.fr' + location.pathname + location.search + location.hash;
  window.stop();

  function render() {
    var body = document.body || document.documentElement.appendChild(document.createElement('body'));
    body.innerHTML = '';
    body.style.cssText = 'margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;'
      + 'font-family:system-ui,-apple-system,sans-serif;background:#111;color:#eee;text-align:center;padding:1.5rem;box-sizing:border-box';
    var box = document.createElement('div');
    var title = document.createElement('h1');
    title.textContent = 'Compilator a déménagé\u00a0!';
    title.style.cssText = 'font-size:1.6rem;margin:0 0 .75rem';
    var text = document.createElement('p');
    text.textContent = 'Nouvelle adresse\u00a0: compilator.fr — pensez à mettre à jour vos favoris. Redirection dans quelques secondes…';
    text.style.cssText = 'margin:0 0 1.25rem;line-height:1.5';
    var link = document.createElement('a');
    link.href = target;
    link.textContent = 'Y aller maintenant';
    link.style.cssText = 'display:inline-block;padding:.6rem 1.2rem;border-radius:999px;background:#f5c542;color:#111;font-weight:600;text-decoration:none';
    box.appendChild(title);
    box.appendChild(text);
    box.appendChild(link);
    body.appendChild(box);
    document.title = 'Compilator a déménagé — compilator.fr';
  }

  render();
  setTimeout(function () { location.replace(target); }, DELAY_MS);
})();
