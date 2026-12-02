(function () {
  var params = new URLSearchParams(window.location.search);
  var rawReturnTo = (params.get('returnTo') || '').trim();
  var mountPrefix = new URL('./', window.location.href).pathname.replace(/\/+$/, '');
  var safeReturnTo = '';
  if (
    rawReturnTo &&
    rawReturnTo.length <= 512 &&
    rawReturnTo.startsWith('/') &&
    !rawReturnTo.startsWith('//') &&
    rawReturnTo.indexOf('\\') === -1 &&
    !/[\r\n\0]/.test(rawReturnTo)
  ) {
    try {
      var parsedReturn = new URL(rawReturnTo, window.location.origin);
      var withinMount =
        !mountPrefix ||
        parsedReturn.pathname === mountPrefix ||
        parsedReturn.pathname.startsWith(mountPrefix + '/');
      if (parsedReturn.origin === window.location.origin && withinMount) {
        safeReturnTo = parsedReturn.pathname + parsedReturn.search + parsedReturn.hash;
      }
    } catch {
      safeReturnTo = '';
    }
  }
  var returnTo = safeReturnTo || './';
  var ssoLink = document.getElementById('sso-link');
  if (ssoLink && safeReturnTo) {
    var ssoUrl = new URL('./api/sim2real/auth/uc/login', window.location.href);
    ssoUrl.searchParams.set('returnTo', safeReturnTo);
    ssoLink.setAttribute('href', ssoUrl.pathname + ssoUrl.search);
  }
  var form = document.getElementById('form');
  var error = document.getElementById('error');
  var button = document.getElementById('submit');
  if (!form || !error || !button) return;
  function showError(message) {
    error.textContent = message;
    error.style.display = 'block';
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = '登 录';
  }
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    error.style.display = 'none';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.replaceChildren();
    var spinner = document.createElement('span');
    spinner.className = 'spinner';
    spinner.setAttribute('aria-hidden', 'true');
    var srText = document.createElement('span');
    srText.className = 'sr-only';
    srText.textContent = '正在登录…';
    button.append(spinner, srText);
    fetch('./api/sim2real/auth/uc/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userName: String(document.getElementById('userName')?.value || '').trim(),
        password: String(document.getElementById('password')?.value || ''),
      }),
    })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return {};
          })
          .then(function (body) {
            return { ok: response.ok, body: body };
          });
      })
      .then(function (result) {
        if (result.ok && result.body && result.body.ok !== false) {
          window.location.assign(returnTo);
          return;
        }
        showError((result.body && result.body.message) || '账号或密码不正确，请检查后重试。');
      })
      .catch(function () {
        showError('登录服务暂时不可用，请稍后重试。');
      });
  });
})();
