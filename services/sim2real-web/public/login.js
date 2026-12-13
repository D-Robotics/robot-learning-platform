(function () {
  // Message lookup keyed by the Chinese source; see i18n.js. Without the
  // runtime the source is shown as written, placeholders filled.
  function t(source, params) {
    const runtime = globalThis.SimI18n;
    if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);
    return params
      ? source.replace(/\{([A-Za-z_]\w*)\}/g, (whole, name) =>
          Object.hasOwn(params, name) ? String(params[name]) : whole,
      )
      : source;
  }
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

  // 邀请码注册（默认关闭）：入口仅在发现端点返回 mode=invite 时出现，
  // 发现失败、非 200 或任何其他取值都保持隐藏（fail closed）。
  var REGISTRATION_ENDPOINT = './api/v1/duck/auth/registration';
  var REGISTER_ENDPOINT = './api/v1/duck/auth/register';
  // 现有账号密码登录路径：登录中继先询问本部署的账号源（运维配置的账号、
  // 邀请注册账号），都不认识时再转发 Studio。
  var RELAY_LOGIN_ENDPOINT = './api/sso/login';
  var DIRECT_LOGIN_ENDPOINT = './api/sim2real/auth/uc/session';
  var ROLE_LABELS = {
    viewer: t('只读'),
    editor: t('编辑'),
    operator: t('操作'),
    owner: t('所有者'),
    admin: t('管理员'),
  };
  var registrationMode = 'off';
  // 发现请求（未发出时为 null）；登录提交会等它返回后再选择端点。
  var registrationReady = null;

  var registerPanel = document.getElementById('register-panel');
  var registerForm = document.getElementById('register-form');
  var registerEntry = document.getElementById('register-entry');
  var registerToggle = document.getElementById('register-toggle');
  var registerBack = document.getElementById('register-back');
  var registerSubmit = document.getElementById('register-submit');
  var registerStatus = document.getElementById('register-status');
  var registrationWired = Boolean(
    registerPanel &&
    registerForm &&
    registerEntry &&
    registerToggle &&
    registerBack &&
    registerSubmit &&
    registerStatus,
  );

  function showError(message) {
    error.textContent = message;
    error.style.display = 'block';
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = t('登 录');
  }

  function postJson(url, payload) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (response) {
      return response
        .json()
        .catch(function () {
          return {};
        })
        .then(function (body) {
          return { ok: response.ok, status: response.status, body: body };
        });
    });
  }

  // invite 模式下先走登录中继；中继在本部署不可用（未配置 Studio、上游不可达）
  // 时回退到原有直登端点，既有登录行为不变。账号服务自身不可用时直接提示，
  // 不再回退，避免把“账号库故障”显示成“密码错误”。
  function loginRequest(userName, password) {
    var direct = function () {
      return postJson(DIRECT_LOGIN_ENDPOINT, { userName: userName, password: password });
    };
    var relayFirst = function () {
      if (registrationMode !== 'invite') return direct();
      return postJson(RELAY_LOGIN_ENDPOINT, {
        method: 'account',
        userName: userName,
        password: password,
      }).then(function (relay) {
        var relayCode = relay.body && typeof relay.body.error === 'string' ? relay.body.error : '';
        var relayCannotServe =
          relay.status === 502 ||
          (relay.status === 503 &&
            (relayCode === 'SIM2REAL_SSO_NOT_CONFIGURED' ||
              relayCode === 'SIM2REAL_LOGIN_RELAY_NOT_CONFIGURED'));
        return relayCannotServe ? direct() : relay;
      });
    };
    // 发现请求尚未返回时先等它，避免邀请账号在首屏竞态下被送到直登端点。
    return registrationReady ? registrationReady.then(relayFirst) : relayFirst();
  }

  function discoverRegistration() {
    // 没有页面骨架或不支持 fetch 时保持原样，不影响登录。
    if (!registrationWired || typeof window.fetch !== 'function') return;
    registrationReady = window
      .fetch(REGISTRATION_ENDPOINT, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (response) {
        return response.ok
          ? response.json().catch(function () {
              return null;
            })
          : null;
      })
      .then(function (body) {
        if (!body || body.ok !== true || body.mode !== 'invite') return;
        registrationMode = 'invite';
        registerEntry.hidden = false;
        // 本部署同时接受邀请注册的账号，登录说明随之更新。
        var subtitle = document.querySelector('.sub');
        if (subtitle)
          subtitle.textContent = t('使用账号密码或企业 SSO 登录，继续你的机器人学习工作区。');
      })
      .catch(function () {
        // 发现失败：注册入口保持隐藏。
      });
  }

  function showRegistration(show) {
    registerPanel.hidden = !show;
    // 关闭注册面板后恢复入口，仍只在发现端点确认 invite 模式时可见。
    registerEntry.hidden = show || registrationMode !== 'invite';
    form.hidden = show;
    registerToggle.setAttribute('aria-expanded', show ? 'true' : 'false');
    error.style.display = 'none';
    registerStatus.hidden = true;
    var focusTarget = show
      ? document.getElementById('register-username')
      : document.getElementById('userName');
    if (focusTarget) focusTarget.focus();
  }

  function wireRegistration() {
    if (!registrationWired) return;
    registerToggle.addEventListener('click', function () {
      showRegistration(true);
    });
    registerBack.addEventListener('click', function () {
      showRegistration(false);
    });
    registerForm.addEventListener('submit', function (event) {
      event.preventDefault();
      error.style.display = 'none';
      registerStatus.hidden = true;
      registerSubmit.disabled = true;
      registerSubmit.setAttribute('aria-busy', 'true');
      postJson(REGISTER_ENDPOINT, {
        username: String(document.getElementById('register-username')?.value || '').trim(),
        password: String(document.getElementById('register-password')?.value || ''),
        inviteCode: String(document.getElementById('register-invite')?.value || '').trim(),
      })
        .then(function (result) {
          registerSubmit.disabled = false;
          registerSubmit.removeAttribute('aria-busy');
          if (!result.ok || !result.body || result.body.ok !== true) {
            showError((result.body && result.body.message) || t('注册未完成，请检查填写内容后重试。'));
            return;
          }
          var user = result.body.user || {};
          var username = typeof user.username === 'string' ? user.username : '';
          var roleLabel = ROLE_LABELS[user.role] || String(user.role || '');
          // 注册不签发会话：清空口令与邀请码后回到登录表单，走既有登录路径。
          registerForm.reset();
          if (username && document.getElementById('userName')) {
            document.getElementById('userName').value = username;
          }
          showRegistration(false);
          registerStatus.textContent = roleLabel
            ? t('注册成功（角色：{roleLabel}）。请使用刚设置的密码登录。', { roleLabel })
            : t('注册成功。请使用刚设置的密码登录。');
          registerStatus.hidden = false;
          // 用户名已回填，焦点直接落在密码框，便于紧接着登录。
          if (document.getElementById('password')) document.getElementById('password').focus();
        })
        .catch(function () {
          registerSubmit.disabled = false;
          registerSubmit.removeAttribute('aria-busy');
          showError(t('注册服务暂时不可用，请稍后重试。'));
        });
    });
  }

  wireRegistration();
  discoverRegistration();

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
    srText.textContent = t('正在登录…');
    button.append(spinner, srText);
    loginRequest(
      String(document.getElementById('userName')?.value || '').trim(),
      String(document.getElementById('password')?.value || ''),
    )
      .then(function (result) {
        if (result.ok && result.body && result.body.ok !== false) {
          window.location.assign(returnTo);
          return;
        }
        showError((result.body && result.body.message) || t('账号或密码不正确，请检查后重试。'));
      })
      .catch(function () {
        showError(t('登录服务暂时不可用，请稍后重试。'));
      });
  });
})();
