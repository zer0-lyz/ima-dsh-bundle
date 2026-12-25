window.__ModuleLoader__.load({
  id: 'ima-dsh-bundle',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PREFIX = '/api/ima-guide';
    const OWN_NAME = 'ima-plugin';
    const NS = 'local-ima-guide';
    const PANEL_ID = 'ima-guide';
    const TAB_ID = 'ima-dsh-bundle/sidebar';
    const DIAG_KEY = 'ima-guide:diag';
    const IMA_LOGIN_URL = 'https://ima.qq.com/';
    const IMA_API_KEY_URL = 'https://ima.qq.com/agent-interface';
    const IMA_LOGIN_FLAG = 'ima-guide:login-started';
    // 旧宿主没有 /draft/clear：用只含标记的草稿覆盖旧值，避免迁移期间残留凭据；新客户端和服务端都忽略这个标记。
    const DRAFT_CLEARED = '__ima_dsh_setup_cleared__';

    // DSH 右侧内置浏览器是一个 Electron <webview>，和面板在同一个渲染进程里。
    // 通过它在 IMA 页面里读取本地登录态，只填回本机表单/草稿，不打印、不发到对话。
    function readLoginStarted() {
      try { return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(IMA_LOGIN_FLAG) === '1'; } catch { return false; }
    }

    function rememberLoginStarted() {
      try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(IMA_LOGIN_FLAG, '1'); } catch {}
    }
    function forgetLoginStarted() {
      try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(IMA_LOGIN_FLAG); } catch {}
    }
    // DSH 的 remote 调用以 { ok, value, error } 返回；失败不会总抛异常。
    function remoteFailure(result) {
      if (!result || result.ok !== false) return '';
      const error = result.error;
      if (typeof error === 'string') return error;
      return error && typeof error.message === 'string' ? error.message : '';
    }

    function findImaWebview() {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
      let webviews = [];
      try { webviews = Array.from(document.querySelectorAll('webview')); } catch { webviews = []; }
      const urlOf = element => {
        try {
          if (element && typeof element.getURL === 'function') {
            const value = String(element.getURL() || '');
            if (value) return value;
          }
        } catch {}
        try { return element && typeof element.getAttribute === 'function' ? String(element.getAttribute('src') || '') : ''; } catch { return ''; }
      };
      for (const element of webviews) {
        const url = urlOf(element);
        if (url.includes('ima.qq.com')) return { element, url };
      }
      // 刚打开还在加载时 getURL() 可能为空：退回唯一的侧栏浏览器 webview（带宿主标记）。
      const tagged = webviews.filter(element => { try { return Boolean(element && element.dataset && element.dataset.sidebarBrowserFrame === 'webview'); } catch { return false; } });
      if (tagged.length === 1) return { element: tagged[0], url: urlOf(tagged[0]) };
      return null;
    }

    // 在 IMA 页面里同时读取本地账号登录态和页面真实请求头 x-ima-cookie 的环境字段；
    // 两者缺一不可：本地存储只有账号字段，直接把它当完整 Cookie 会导致 RAG 会话初始化失败。
    const IMA_WEBVIEW_PROBE = `(() => {
  const text = value => (value === undefined || value === null ? '' : String(value));
  const accountKey = 'ima-universal-local-storage-accountInfo';
  const readAccount = () => { try { return JSON.parse(localStorage.getItem(accountKey) || '{}') || {}; } catch (error) { return {}; } };
  const accountParts = account => [
    account && (account.uid || account.userId) ? 'IMA-UID=' + text(account.uid || account.userId) : '',
    account && account.token ? 'IMA-TOKEN=' + text(account.token) : '',
    account && account.refreshToken ? 'IMA-REFRESH-TOKEN=' + encodeURIComponent(text(account.refreshToken)) : '',
    account && account.idType ? 'UID-TYPE=' + text(account.idType) : '',
    account && account.tokenType ? 'TOKEN-TYPE=' + text(account.tokenType) : '',
  ].filter(Boolean).join('; ');
  const loginKeys = ['IMA-UID', 'IMA-TOKEN', 'IMA-REFRESH-TOKEN', 'UID-TYPE', 'TOKEN-TYPE', 'USER_ID'];
  const envParts = header => text(header).split(';').map(part => part.trim()).filter(part => {
    const eq = part.indexOf('=');
    if (eq <= 0) return false;
    const key = part.slice(0, eq).trim().toUpperCase();
    const value = part.slice(eq + 1).trim();
    return value && !/^<redacted>$/i.test(value) && !loginKeys.includes(key);
  });
  const merge = header => {
    const cleanHeader = envParts(header).join('; ');
    const account = accountParts(readAccount());
    return [cleanHeader, account].filter(Boolean).join('; ');
  };
  const accountReady = account => {
    const parts = accountParts(account);
    return /(?:^|;\\s*)IMA-TOKEN=[^;\\s]+/.test(parts) && /(?:^|;\\s*)IMA-UID=[^;\\s]+/.test(parts);
  };
  const cap = window.__imaDshCap || (window.__imaDshCap = { v: '' });
  if (!window.__imaDshHooked) {
    window.__imaDshHooked = true;
    const lower = key => String(key || '').toLowerCase();
    const originalHeader = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader = function (key, value) {
      if (lower(key) === 'x-ima-cookie' && value) cap.v = String(value);
      return originalHeader.apply(this, arguments);
    };
    const originalFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        const headers = init && init.headers;
        if (headers) {
          const entries = typeof headers.entries === 'function' ? [...headers.entries()] : Object.entries(headers);
          for (const [key, value] of entries) if (lower(key) === 'x-ima-cookie' && value) cap.v = String(value);
        }
        if (input && typeof input === 'object' && input.headers && typeof input.headers.forEach === 'function') {
          input.headers.forEach((value, key) => { if (lower(key) === 'x-ima-cookie' && value) cap.v = String(value); });
        }
      } catch (error) {}
      return originalFetch.apply(this, arguments);
    };
    // Headers.prototype.set/append：IMA 的 ky/fetch 包装器会在 Request headers 上 set auth 头，
    // 在原型层拦截可确保即使 fetch 已被提前捕获也能抓到。
    const origHeadersSet = Headers.prototype.set;
    Headers.prototype.set = function (key, value) {
      if (lower(key) === 'x-ima-cookie' && value) cap.v = String(value);
      return origHeadersSet.apply(this, arguments);
    };
    const origHeadersAppend = Headers.prototype.append;
    Headers.prototype.append = function (key, value) {
      if (lower(key) === 'x-ima-cookie' && value) cap.v = String(value);
      return origHeadersAppend.apply(this, arguments);
    };
  }
  return new Promise(resolve => {
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      const account = readAccount();
      if (envParts(cap.v).length && accountReady(account)) {
        clearInterval(timer);
        resolve(JSON.stringify({ ok: true, cookie: merge(cap.v), source: 'header+localStorage' }));
        return;
      }
      if (tries >= 32) {
        clearInterval(timer);
        resolve(JSON.stringify({ ok: false, error: accountReady(account) ? 'header-missing' : 'login-missing' }));
      }
    }, 250);
  });
})()`;

    const dictionaries = {
      zh: {
        panel: 'IMA 知识库', title: 'IMA 知识库', refresh: '刷新', refreshing: '刷新中…',
        thread: '当前对话', threadUnknown: '未识别到当前对话（在右侧栏打开本面板即可识别）',
        connection: '连接', status: '连接状态', toolsReady: 'IMA 工具已就绪', toolsMissing: '当前会话看不到 IMA 工具', toolsUnknown: '工具注册表不可用',
        noRows: '还没有 IMA 连接，展开后完成配置。', rowOn: '已启用', rowOff: '已停用', rowFailed: '启动失败',
        kb: '知识库', kbLoading: '正在读取知识库…', kbEmpty: '没有读到知识库。', kbError: '读取知识库失败。',
        kbOwn: '自建', kbShared: '共享', kbSubscribed: '订阅', kbOther: '其他',
        docs: '篇', current: '当前', confirm: '确认选择', confirming: '正在保存…', clear: '取消选择',
        kbHint: '可多选：点一行勾选或取消，可以按分组全选，也可以「全选所有」；提问时会对勾选的每个库分别检索再汇总。一个都不勾也可以提问，我会自己挑合适的库。',
        selectedBadge: '已选定',
        selected: '已选定', selectedHint: '下一步：回到对话框直接提问；勾选后只查这里选中的库，一个都不勾时我会自己挑合适的库。',
        noneTitle: '还没有勾选知识库', noneHint: '可以在下面勾选一个或多个；不勾也可以直接提问，我会自己挑合适的库。',
        askIdMissing: '部分所选知识库的问答 ID 未验证，请取消后重新勾选；未验证的库不能用于问答。',
        needKb: '先点选一个知识库。', cleared: '已取消选择。', saved2: '已更新选择。',
        selectAll: '全选所有', clearAll: '取消全选', groupAll: '全选', groupClear: '取消',
        setup: '连接配置', setupHint: '一共 4 步，每步都标了状态；做完前 3 步再保存。',
        step1: '填 API Key', step2: '在浏览器里登录 IMA', step3: '抓取 Cookie', step4: '保存连接',
        step2Hint: '点下面的按钮，在 DSH 右侧内置浏览器里打开 IMA 并扫码登录；保持页面打开，登录后到第 3 步点「从内置浏览器完成授权」。',
        step2Doing: '已打开 IMA 登录页；请在浏览器里完成登录，再按第 3 步取登录态。',
        step3Hint: '点「完成授权」→ 若提示没抓到，去右侧 IMA 页面做任一操作（点进一个知识库 / 刷新 / 发消息都行）→ 回来再点一次即可。Cookie 只留在本机面板和草稿里，不要发到对话中。',
        authFromBrowser: '从内置浏览器完成授权', authBusy: '正在读取内置浏览器登录态…',
        authNoBrowser: '没找到 DSH 内置浏览器里的 IMA 登录页：请先点第 2 步的按钮打开并登录，保持页面打开后再试。',
        authNotLoggedIn: '内置浏览器里还没读到完整的 IMA 登录态：请确认已在右侧浏览器登录 IMA，再点一次。',
        authHeaderMissing: '钩子已就绪，但还没等到带 x-ima-cookie 的请求。去右侧 IMA 页面做任一操作（点进一个知识库 / 刷新 / 发消息），然后回来再点一次本按钮。',
        authDone: '已从内置浏览器读取登录态并填入 Cookie（未验证）；确认后点第 4 步「保存连接」。',
        authFailed: '读取内置浏览器登录态失败：请确认右侧 IMA 页面已打开并登录，或展开「手动填入 Cookie」。',
        openBrowser: '在 DSH 内置浏览器中登录', browserOpening: '正在打开…',
        browserUnavailable: '打不开浏览器：请手动访问 https://ima.qq.com/ 登录。',
        browserOpenedExternal: 'DSH 内置浏览器不可用，已改用系统浏览器打开 IMA 登录页。',
        browserNavigated: '已在 DSH 右侧内置浏览器打开 IMA，请在那里完成登录。',
        step4Hint: '前 3 步都完成后保存，插件会新建一条名为 ima-plugin 的连接。',
        aiSetup: '一键 AI 配置', aiSetupBusy: '正在打开配置助手…', aiSetupStarted: '已在新对话中启动 IMA 配置助手。',
        aiSetupPrompt: '请协助我完成 IMA 知识库插件配置。优先使用右侧栏「连接配置」中的本地设置流程；如果需要 API Key、Cookie 或其他凭据，请让我只在插件侧栏的本地表单中输入，绝不要要求我把凭据发到聊天里，也不要把任何凭据写入或转发到对话。请按步骤指导我，只有我确认本地保存后，才检查连接状态；不要假设配置已完成或宣称未验证的结果。',
        aiAssist: 'AI 辅助配置', aiAssistBusy: '正在打开配置助手…',
        aiProgress: '当前配置进度（仅供 AI 参考，不含任何凭据）：',
        aiStuck3: '用户卡在第 3 步「抓取 Cookie」：浏览器桥未连接时自动抓取不可用。请直接带用户走手动流程：先打开 IMA 登录页并登录；然后在 IMA 页面按 F12 → Console 粘贴下面这段脚本并回车；脚本会把完整 Cookie 复制到剪贴板；最后让用户把 Cookie 粘贴到插件侧栏第 3 步的输入框并保存。Cookie 是凭据，只能进插件本地表单，绝不能发到这个对话里。',
        aiSnippetHeading: '第 3 步的控制台脚本（不含凭据，可原样给用户）：',
        draftSave: '保存草稿', draftSaving: '保存草稿中…', draftSaved: '草稿已保存，重开面板会自动填回。',
        removeSetup: '解除全部配置', removing: '正在清除…', removeSetupDone: '已解除 IMA 连接并清除本地草稿，可以重新开始配置。',
        removeSetupHint: '会删除 ima-plugin 连接、已保存的 API Key / Cookie 和本地草稿；不会退出浏览器里的 IMA 账号。',
        removeFailed: '解除 IMA 连接失败', localClearFailed: 'IMA 连接已解除，但本地草稿未能清除',
        stTodo: '未完成', stDoing: '进行中', stDone: '已完成', stBlocked: '还差这一步',
        blockedHint: '先把上面标成「还差这一步」的步骤做完，再保存。',
        key: 'API Key', keyHint: '粘贴在 IMA 开放平台申请的 API Key', keyLink: '前往 IMA 开放平台获取 API Key 和 Client ID →', loginLink: '打开 IMA 登录页 →',
        path: 'server.mjs 路径', pathHint: 'server.mjs 是本插件配套的本地 IMA 桥接服务脚本，不是 IMA 官方页面上能复制的参数（那里只有 API Key / Client ID）；自动定位失败时请填它的完整路径。', pathAuto: '已自动识别', client: 'Client ID', clientAuto: '已自动读取',
        bridge: '浏览器桥', bridgeOk: '已连接', bridgeBad: '未连接', bridgeHint: '自动抓取授权需要 opencli 浏览器扩展；未连接时可展开下方「手动填入 Cookie」。',
        login: '登录授权', loginDone: '已打开登录页', capture: '完成授权', capturing: '正在抓取…', captured: 'Cookie 格式已填写，尚未验证',
        cookie: 'x-ima-cookie', cookieManual: '手动填入 Cookie', cookieHint: '浏览器登录 IMA 后，F12 → Network → 发一条消息 → 复制 /cgi-bin/assistant/qa 请求头里的 x-ima-cookie；里面必须带 IMA-TOKEN、IMA-UID、IMA-REFRESH-TOKEN，否则服务端会报登录过期。',
        step2Manual: '没装 opencli 也能用：点下面的链接会在浏览器新标签打开 IMA 登录页，登录后回来做第 3 步。',
        loginManual: '打开 IMA 登录页',
        bridgeHintManual: '没有检测到 opencli 浏览器扩展：自动抓取暂时不可用，可以按第 3 步手动取 Cookie；装好扩展后刷新面板就能恢复自动路径。',
        step3Manual: '在刚打开的 IMA 页面按 F12 → Console，粘贴下面这段代码回车；它会自动把完整 Cookie 复制到剪贴板，再粘贴到下面的输入框。',
        copySnippet: '复制代码', copiedSnippet: '已复制',
        snippetMissing: '控制台代码还没加载出来：重启一次 DSH 就会出现在这里。',
        cookieIncomplete: 'Cookie 不完整：需要账号字段 IMA-TOKEN / IMA-UID，还需要请求头 x-ima-cookie 里的环境字段（如 IMA-GUID、PLATFORM）。请重新点「从内置浏览器完成授权」，或用上面的控制台代码重新取一次。',
        save: '保存连接', update: '更新连接', saving: '正在保存…',
        needKey: '请先粘贴 API Key。', needPath: '没有找到 server.mjs，请填写绝对路径。', needClient: '请填写 Client ID。',
        needCookie: '还没有授权：先点「登录授权」，或手动填入 Cookie。',
        foreign: '已存在别的 IMA 连接，请在连接器管理器里维护；这里不会重复创建。',
        readyNote: '已有可用的 IMA 连接（{name}），这里不用再新建；需要更换请到连接器管理器。',
        configuredNote: '连接 {name} 已保存全部配置；出于安全不显示明文。需要重新开始请点「解除全部配置」。',
        configuredStep1: 'API Key 和 Client ID 已保存。', configuredStep2: 'IMA 登录已完成。', configuredStep3: 'x-ima-cookie 已保存。',
        saved: '连接已保存，工具就绪后即可使用。', failed: '操作失败，请到连接器管理器查看。',
        crashed: 'IMA 面板渲染失败。',
      },
      en: {
        panel: 'IMA knowledge bases', title: 'IMA knowledge bases', refresh: 'Refresh', refreshing: 'Refreshing…',
        thread: 'Conversation', threadUnknown: 'Current conversation not detected (open this panel in the right sidebar)',
        connection: 'Connection', status: 'Connection', toolsReady: 'IMA tools ready', toolsMissing: 'IMA tools not visible in this session', toolsUnknown: 'Tool registry unavailable',
        noRows: 'No IMA connection yet; expand to finish the setup.', rowOn: 'on', rowOff: 'off', rowFailed: 'failed to start',
        kb: 'Knowledge bases', kbLoading: 'Reading knowledge bases…', kbEmpty: 'No knowledge base returned.', kbError: 'Failed to read knowledge bases.',
        kbOwn: 'Own', kbShared: 'Shared', kbSubscribed: 'Subscribed', kbOther: 'Other',
        docs: 'docs', current: 'current', confirm: 'Confirm selection', confirming: 'Saving…', clear: 'Clear selection',
        kbHint: 'Multi-select: click a row to tick or untick it, tick a whole group, or use "Select all"; questions are asked against every ticked knowledge base and merged. With nothing ticked you can still ask and I will pick suitable ones.',
        selectedBadge: 'Selected',
        selected: 'Selected', selectedHint: 'Next: just ask in the chat; only the ticked knowledge bases are queried, and with nothing ticked I pick suitable ones.',
        noneTitle: 'No knowledge base ticked yet', noneHint: 'Tick one or more below, or just ask and I will pick suitable ones.',
        askIdMissing: 'Some selected knowledge bases have an unverified question ID. Untick and reselect them; unverified bases cannot be queried.',
        needKb: 'Pick a knowledge base first.', cleared: 'Selection cleared.', saved2: 'Selection updated.',
        selectAll: 'Select all', clearAll: 'Clear all', groupAll: 'All', groupClear: 'Clear',
        setup: 'Setup', setupHint: 'Four steps, each with its own status; finish the first three, then save.',
        step1: 'Paste the API key', step2: 'Sign in to IMA in your browser', step3: 'Capture the cookie', step4: 'Save the connection',
        step2Hint: 'Press the button below to open IMA in the DSH sidebar browser and sign in; keep the page open, then use "Authorize from the DSH browser" in step 3.',
        step2Doing: 'The IMA login page is open. Sign in there, then capture the login state in step 3.',
        step3Hint: 'Click "Authorize" → if it says the header was not captured, do any action on the IMA page (open a KB / refresh / send a message) → come back and click again. The cookie stays in the local panel and draft only; never send it in chat.',
        authFromBrowser: 'Authorize from the DSH browser', authBusy: 'Reading the login state from the DSH browser…',
        authNoBrowser: 'No IMA page found in the DSH sidebar browser. Open it with the step 2 button, sign in, keep it open, then try again.',
        authNotLoggedIn: 'No complete IMA login state was found in the DSH browser. Make sure you signed in there, then try again.',
        authHeaderMissing: 'Hook is ready but no x-ima-cookie request arrived yet. Do any action on the IMA page (open a KB / refresh / send a message), then click this button again.',
        authDone: 'Login state read from the DSH browser and filled into the cookie field (not verified yet). Save the connection in step 4.',
        authFailed: 'Could not read the login state from the DSH browser. Make sure the IMA page is open and signed in, or use "Paste cookie manually".',
        openBrowser: 'Sign in in the DSH browser', browserOpening: 'Opening…',
        browserUnavailable: 'Could not open a browser. Open https://ima.qq.com/ manually and sign in.',
        browserOpenedExternal: 'The DSH sidebar browser is unavailable, so the IMA login page was opened in your default browser.',
        browserNavigated: 'IMA is open in the DSH sidebar browser. Sign in there.',
        step4Hint: 'Save after the first three steps; the plugin creates a connection named ima-plugin.',
        aiSetup: 'Set up with AI', aiSetupBusy: 'Opening setup assistant…', aiSetupStarted: 'The IMA setup assistant was started in a new conversation.',
        aiSetupPrompt: 'Help me set up the IMA knowledge-base plugin. Prefer the local setup flow in the right sidebar under Connection setup. If an API key, cookie, or other credential is needed, ask me to enter it only in the plugin sidebar’s local form; never ask me to post credentials in chat or write/forward credentials into this conversation. Guide me step by step, and check connection status only after I confirm the local save. Do not assume setup is complete or claim unverified results.',
        aiAssist: 'AI assist', aiAssistBusy: 'Opening setup assistant…',
        aiProgress: 'Current setup progress (for the AI only; contains no credentials):',
        aiStuck3: 'The user is stuck on step 3 (capturing the cookie): automatic capture is unavailable because the browser bridge is not connected. Walk them through the manual flow: open the IMA login page and sign in; press F12 → Console on the IMA page, paste the snippet below and press Enter; the snippet copies the full cookie to the clipboard; then have the user paste the cookie into step 3’s box in the plugin sidebar and save. The cookie is a credential: it only goes into the plugin’s local form, never into this conversation.',
        aiSnippetHeading: 'Console snippet for step 3 (no credentials; hand it to the user as-is):',
        draftSave: 'Save draft', draftSaving: 'Saving draft…', draftSaved: 'Draft saved; it will be restored next time.',
        removeSetup: 'Clear all settings', removing: 'Clearing…', removeSetupDone: 'The IMA connection and local setup draft were removed. You can start setup again.',
        removeSetupHint: 'Deletes the ima-plugin connection, the saved API key / cookie and the local setup draft. Your IMA browser sign-in is not affected.',
        removeFailed: 'Could not remove the IMA connection', localClearFailed: 'The IMA connection was removed, but the local setup draft could not be cleared',
        stTodo: 'To do', stDoing: 'In progress', stDone: 'Done', stBlocked: 'Still needed',
        blockedHint: 'Finish the steps marked "Still needed" above, then save.',
        key: 'API key', keyHint: 'Paste the API key from the IMA open platform', keyLink: 'Get your API key and Client ID on the IMA open platform →', loginLink: 'Open the IMA login page →',
        path: 'server.mjs path', pathHint: 'server.mjs is the local IMA bridge script bundled with this plugin — it is not a parameter you can copy from the IMA site (that page only gives an API key / Client ID). If auto-detection fails, enter its full path.', pathAuto: 'auto-detected', client: 'Client ID', clientAuto: 'auto-read',
        bridge: 'Browser bridge', bridgeOk: 'connected', bridgeBad: 'not connected', bridgeHint: 'Automatic capture needs the opencli browser extension; without it, expand "Paste cookie manually" below.',
        login: 'Authorize', loginDone: 'Login page opened', capture: 'Finish authorization', capturing: 'Capturing…', captured: 'Cookie entered; not verified',
        cookie: 'x-ima-cookie', cookieManual: 'Paste cookie manually', cookieHint: 'After signing in to IMA: F12 → Network → send a message → copy the x-ima-cookie request header of /cgi-bin/assistant/qa; it must contain IMA-TOKEN, IMA-UID and IMA-REFRESH-TOKEN, otherwise the server reports an expired login.',
        step2Manual: 'No opencli needed: the link below opens the IMA login page in a new browser tab; sign in, then come back for step 3.',
        loginManual: 'Open the IMA login page',
        bridgeHintManual: 'The opencli browser extension was not detected, so automatic capture is unavailable for now; follow step 3 to paste the cookie manually. Install the extension and refresh the panel to get the automatic path back.',
        step3Manual: 'On the IMA page press F12 → Console, paste the code below and press Enter; it copies the full cookie to your clipboard, then paste it into the box below.',
        copySnippet: 'Copy code', copiedSnippet: 'Copied',
        snippetMissing: 'The console code is not loaded yet; restart DSH once and it will show up here.',
        cookieIncomplete: 'Incomplete cookie: it needs the account fields IMA-TOKEN / IMA-UID and the environment fields from the x-ima-cookie request header (such as IMA-GUID and PLATFORM). Authorize from the DSH browser again or run the console code above.',
        save: 'Save connection', update: 'Update connection', saving: 'Saving…',
        needKey: 'Paste the API key first.', needPath: 'server.mjs not found; enter an absolute path.', needClient: 'Enter the Client ID.',
        needCookie: 'Not authorized yet: click "Authorize" or paste the cookie manually.',
        foreign: 'Another IMA connection already exists; manage it in the connector manager. Nothing is created here.',
        readyNote: 'A ready IMA connection already exists ({name}); nothing to create here. Manage it in the connector manager.',
        configuredNote: 'Connection {name} already has everything saved; values are not shown for safety. To start over, click "Clear all settings".',
        configuredStep1: 'API key and Client ID are saved.', configuredStep2: 'IMA sign-in is done.', configuredStep3: 'x-ima-cookie is saved.',
        saved: 'Connection saved; it works once the tools are ready.', failed: 'Operation failed; check the connector manager.',
        crashed: 'IMA panel failed to render.',
      },
    };

    // 与 connector-suite 同一套主题变量，深浅色都跟着宿主走。
    const OK = 'var(--dsw-alias-state-success-primary,#2e7d32)';
    const BAD = 'var(--dsw-alias-state-error-primary,#c0392b)';
    const WARN = 'var(--dsw-alias-state-warn-primary,#b26a00)';
    const BRAND = 'var(--dsw-alias-brand-primary,#2f6fed)';
    // 选中态的圆点用固定蓝，和左侧会话列表的选中蓝保持一致，不随主题主色变黑。
    const ACCENT = '#2f6fed';
    const S = {
      // 占满宿主侧栏给面板的可用宽度，不设像素上限；窄侧栏由 minWidth/overflowWrap 收拢，宽侧栏随容器伸展。
      root: { width: '100%', padding: '10px 12px 16px', fontSize: 13, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary,#222)', overflow: 'auto', height: '100%', boxSizing: 'border-box', minWidth: 0, overflowWrap: 'anywhere' },
      head: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 },
      title: { fontSize: 14, fontWeight: 600 },
      section: { borderTop: '1px solid var(--dsw-alias-border-l1,#ececec)', marginTop: 12, paddingTop: 10 },
      sectionHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 },
      sectionLabel: { fontSize: 11, fontWeight: 600, letterSpacing: '0.02em', color: 'var(--dsw-alias-label-secondary,#999)' },
      card: { border: '1px solid var(--dsw-alias-border-l1,#ececec)', borderRadius: 8, padding: '8px 10px', marginTop: 10 },
      cardHead: { display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: 0, border: 'none', background: 'transparent', color: 'inherit', fontFamily: 'inherit', fontSize: 13, fontWeight: 600, textAlign: 'left', cursor: 'pointer' },
      caret: { fontSize: 11, color: 'var(--dsw-alias-label-secondary,#999)', flexShrink: 0 },
      cardSummary: { marginLeft: 'auto', fontSize: 12, fontWeight: 400, color: 'var(--dsw-alias-label-secondary,#999)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
      row: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0', minWidth: 0 },
      grow: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      dot: { width: 6, height: 6, borderRadius: '50%', flexShrink: 0 },
      tag: { fontSize: 11, padding: '0 5px', borderRadius: 4, lineHeight: '18px', background: 'var(--dsw-alias-bg-layer-1,#f3f3f3)', color: 'var(--dsw-alias-label-secondary,#777)', flexShrink: 0 },
      badgeSoft: { fontSize: 11, padding: '0 5px', borderRadius: 4, lineHeight: '18px', background: 'var(--dsw-alias-bg-layer-1,#f3f3f3)', color: BRAND, flexShrink: 0 },
      badgeWarn: { fontSize: 11, padding: '0 5px', borderRadius: 4, lineHeight: '18px', background: 'var(--dsw-alias-bg-layer-1,#f3f3f3)', color: WARN, flexShrink: 0 },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary,#999)' },
      // 当前对话那一行：标题可能很长，截断而不是换行，鼠标悬停仍能看到会话 id。
      threadLine: { fontSize: 12, color: 'var(--dsw-alias-label-secondary,#999)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      versionTag: { fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 8, color: 'var(--dsw-alias-label-secondary,#999)', background: 'var(--dsw-alias-bg-layer-1,#f3f3f3)' },
      link: { color: 'var(--dsw-alias-brand-primary,#2f6fed)', textDecoration: 'none', cursor: 'pointer' },
      btn: { fontSize: 12, padding: '3px 8px', borderRadius: 6, whiteSpace: 'nowrap', border: '1px solid var(--dsw-alias-border-l1,#ddd)', background: 'transparent', color: 'inherit', cursor: 'pointer', flexShrink: 0 },
      btnPrimary: { fontSize: 12, padding: '3px 10px', borderRadius: 6, whiteSpace: 'nowrap', border: 'none', background: BRAND, color: '#fff', cursor: 'pointer', flexShrink: 0 },
      iconBtn: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, padding: 0, borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1,#ddd)', background: 'transparent', color: 'var(--dsw-alias-label-secondary,#777)', cursor: 'pointer', flexShrink: 0 },
      field: { display: 'block', margin: '8px 0' },
      input: { display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 4, padding: '5px 8px', fontSize: 12, fontFamily: 'inherit', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1,#ddd)', background: 'transparent', color: 'inherit' },
      textarea: { display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 4, padding: '6px 8px', fontSize: 12, fontFamily: 'inherit', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1,#ddd)', background: 'transparent', color: 'inherit', resize: 'vertical' },
      groupLabel: { fontSize: 11, fontWeight: 600, letterSpacing: '0.02em', color: 'var(--dsw-alias-label-secondary,#999)' },
      // 板块之间用一条横线隔开；板块内的条目挂在一条竖线下面，表示从属关系。
      groupBlock: { marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1,#e6e6e6)' },
      groupFirst: { marginTop: 2 },
      groupHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 },
      groupBar: { flex: 'none', width: 3, height: 12, borderRadius: 2 },
      groupCount: { fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 8, color: 'var(--dsw-alias-label-secondary,#999)', background: 'var(--dsw-alias-bg-layer-1,#f3f3f3)' },
      groupBody: { marginLeft: 4, paddingLeft: 8, borderLeft: '1px solid var(--dsw-alias-border-l1,#ececec)' },
      item: active => ({ display: 'flex', alignItems: 'center', gap: 6, width: '100%', textAlign: 'left', padding: '5px 8px', marginBottom: 2, borderRadius: 6, cursor: 'pointer', border: 'none', background: active ? 'var(--dsw-alias-bg-layer-1,#f3f3f3)' : 'transparent', color: active ? BRAND : 'inherit', fontFamily: 'inherit', fontSize: 13 }),
      // 选中的那一行照左侧会话列表的选中态做：浅蓝底 + 细蓝边 + 「已选定」标记。
      itemSelected: { background: 'var(--dsw-alias-bg-selected,#eaf1ff)', border: '1px solid rgba(47,111,237,0.35)', borderRadius: 8, padding: '5px 8px' },
      // 右侧单选圆点：未选空心，选中实心带白芯。
      radio: { flex: 'none', width: 16, height: 16, borderRadius: '50%', border: '1.5px solid rgba(0,0,0,0.28)', boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
      radioOn: { flex: 'none', width: 16, height: 16, borderRadius: '50%', border: '1.5px solid ' + ACCENT, background: ACCENT, boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
      radioDot: { width: 6, height: 6, borderRadius: '50%', background: '#fff' },
      checkbox: { flex: 'none', width: 16, height: 16, borderRadius: 4, border: '1.5px solid rgba(0,0,0,0.28)', boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
      checkboxOn: { flex: 'none', width: 16, height: 16, borderRadius: 4, border: '1.5px solid ' + ACCENT, background: ACCENT, boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 11, lineHeight: 1 },
      linkBtn: { border: 'none', background: 'transparent', color: BRAND, fontSize: 12, lineHeight: '18px', cursor: 'pointer', padding: '0 4px', fontFamily: 'inherit' },
      itemMain: { flex: 1, minWidth: 0 },
      itemTitle: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      itemMeta: { fontSize: 11, color: 'var(--dsw-alias-label-secondary,#999)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      // 选中/未选中都用一块明显的提示条：选中是蓝底实边，未选中是灰底虚线边。
      bannerOn: { margin: '6px 0 8px', padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-selected,#eaf1ff)', border: '1px solid rgba(47,111,237,0.35)' },
      bannerOff: { margin: '6px 0 8px', padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-1,#f6f6f6)', border: '1px dashed var(--dsw-alias-border-l1,#dcdcdc)' },
      bannerTitle: { fontSize: 13, fontWeight: 600, marginBottom: 2 },
      bannerHint: { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary,#666)' },
      // 分步引导：每步一行，左边序号徽标（做完变 ✓），右边状态胶囊。
      stepFirst: { display: 'flex', gap: 8, padding: '2px 0 10px' },
      step: { display: 'flex', gap: 8, padding: '10px 0', borderTop: '1px solid var(--dsw-alias-border-l1,#eee)' },
      stepBadge: done => ({ flex: 'none', width: 18, height: 18, borderRadius: '50%', fontSize: 11, lineHeight: '18px', textAlign: 'center', fontWeight: 600, background: done ? OK : 'var(--dsw-alias-bg-layer-1,#ececec)', color: done ? '#fff' : 'var(--dsw-alias-label-secondary,#888)' }),
      stepMain: { flex: 1, minWidth: 0 },
      stepHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 },
      stepTitle: { fontSize: 13, fontWeight: 600 },
      stepHint: { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary,#777)', marginBottom: 6 },
      chipTodo: { fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-1,#f0f0f0)', color: 'var(--dsw-alias-label-secondary,#888)' },
      chipDoing: { fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 8, background: 'var(--dsw-alias-state-warn-bg,#fff4e0)', color: WARN },
      chipDone: { fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 8, background: 'var(--dsw-alias-state-success-bg,#e7f5e8)', color: OK },
      chipBlocked: { fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 8, background: 'var(--dsw-alias-state-danger-bg,#fdecea)', color: 'var(--dsw-alias-state-danger-primary,#c62828)' },
      pre: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 12, margin: '6px 0 0', padding: 8, borderRadius: 6, background: 'var(--dsw-alias-bg-layer-1,#f3f3f3)', maxHeight: 320, overflow: 'auto' },
      errorBox: { borderLeft: '2px solid ' + BAD, paddingLeft: 8, margin: '6px 0' },
      warnBox: { borderLeft: '2px solid ' + WARN, paddingLeft: 8, margin: '6px 0' },
      toast: { position: 'sticky', top: 0, zIndex: 1, padding: '6px 10px', borderRadius: 6, color: '#fff', fontSize: 12, marginBottom: 8 },
      disclosure: { display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: 0, border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary,#999)', fontFamily: 'inherit', fontSize: 11, fontWeight: 600, letterSpacing: '0.02em', textAlign: 'left', cursor: 'pointer' },
    };

    let localeService;
    let clientContext;
    const isImaName = value => typeof value === 'string' && /(?:^|[^a-z])ima(?:[^a-z]|$)/i.test(value);
    const shortId = value => (typeof value === 'string' && value.length > 12 ? value.slice(0, 12) + '…' : value || '');

    // 面板看不到控制台，注册结果写进 localStorage，排查「右侧栏没有入口」时直接看它。
    function diag(patch) {
      try {
        const previous = JSON.parse(localStorage.getItem(DIAG_KEY) || '{}');
        localStorage.setItem(DIAG_KEY, JSON.stringify({ ...previous, ...patch }).slice(0, 2000));
      } catch { /* 诊断失败不影响面板 */ }
    }

    // 面板抛错会整片空白，所以每个服务查找都包一层。
    function remoteOf() {
      try {
        if (clientContext && clientContext.remote) return clientContext.remote;
        if (clientContext && typeof clientContext.get === 'function') return clientContext.get('remote') || null;
      } catch { /* 由调用方处理不可用 */ }
      return null;
    }
    function translator() {
      try {
        if (localeService && typeof localeService.bind === 'function') {
          const bound = localeService.bind(NS);
          if (typeof bound === 'function') return key => { try { return bound(key); } catch { return key; } };
        }
      } catch { /* 退回原始 key */ }
      return key => key;
    }
    function useLocale() {
      try {
        if (localeService && typeof React.useSyncExternalStore === 'function' && typeof localeService.subscribe === 'function' && typeof localeService.getSnapshot === 'function') {
          React.useSyncExternalStore(localeService.subscribe.bind(localeService), localeService.getSnapshot.bind(localeService));
        }
      } catch { /* 语言刷新是可选的 */ }
      return translator();
    }
    async function api(path, options) {
      const response = await fetch(PREFIX + path, options);
      const text = await response.text();
      let data = null;
      try { data = JSON.parse(text); } catch { data = null; }
      if (!response.ok) throw new Error((data && data.error) || text || response.statusText);
      return data || {};
    }
    function RefreshIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M20 11a8 8 0 1 0-2.3 6' }), h('path', { d: 'M20 4v7h-7' }));
    }
    function refreshButton(t, busy, onClick) {
      return h('button', { style: S.iconBtn, onClick, disabled: busy, title: busy ? t('refreshing') : t('refresh'), 'aria-label': t('refresh') }, h(RefreshIcon));
    }

    // apply() 把「当前对话」的能力塞进来，面板组件自己拿不到 ctx。
    const panelBridge = { mounted: () => null };
    function useThreadId() {
      const [threadId, setThreadId] = React.useState('');
      React.useEffect(() => {
        let off = () => {};
        try {
          const mounted = panelBridge.mounted();
          if (mounted && typeof mounted.getSnapshot === 'function') {
            setThreadId(mounted.getSnapshot() || '');
            if (typeof mounted.subscribe === 'function') off = mounted.subscribe(() => setThreadId(mounted.getSnapshot() || ''));
          }
        } catch { /* 没有右侧栏上下文就当识别不到 */ }
        return () => { try { off(); } catch { /* 已经解绑 */ } };
      }, []);
      return threadId;
    }

    // 会话标题来自 session 的 title 投影（@deepseek-ai/dsh-session-title 声明的 SessionProjectionMap.title），
    // 走 ctx.get('sessions') 的可选访问，不写进 inject：会话服务缺席时面板照常渲染，只是退回短 id。
    function sessionsOf() {
      try {
        if (clientContext && typeof clientContext.get === 'function') {
          const found = clientContext.get('sessions');
          if (found) return found;
        }
        if (clientContext && clientContext.sessions) return clientContext.sessions;
      } catch { /* 没有会话服务就当没有标题 */ }
      return null;
    }
    function titleOf(value) {
      if (typeof value === 'string') return value.trim();
      if (value && typeof value === 'object') {
        for (const key of ['title', 'text', 'value']) {
          const found = value[key];
          if (typeof found === 'string' && found.trim()) return found.trim();
        }
      }
      return '';
    }
    function useThreadTitle(threadId) {
      const [title, setTitle] = React.useState('');
      React.useEffect(() => {
        let off = () => {};
        if (!threadId) { setTitle(''); return () => {}; }
        try {
          const sessions = sessionsOf();
          const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(threadId) : null;
          const projections = binding && binding.session && binding.session.projections;
          const face = projections && typeof projections.faceOf === 'function' ? projections.faceOf('title') : null;
          if (face && typeof face.getSnapshot === 'function') {
            const read = () => setTitle(titleOf(face.getSnapshot()));
            read();
            if (typeof face.subscribe === 'function') off = face.subscribe(read);
          } else setTitle('');
        } catch { setTitle(''); }
        return () => { try { off(); } catch { /* 已经解绑 */ } };
      }, [threadId]);
      return title;
    }

    // 连接器行只订阅一次，状态卡和配置卡共用。
    function useConnectors() {
      const remote = remoteOf();
      const [state, setState] = React.useState({ loading: true, available: false, revision: '', servers: [] });
      const [epoch, setEpoch] = React.useState(0);
      const waiters = React.useRef([]);
      React.useEffect(() => {
        if (!remote || !remote.connectors || typeof remote.$stream !== 'function') { setState({ loading: false, available: false, revision: '', servers: [] }); return; }
        let active = true;
        const stream = remote.$stream({ name: 'IMA connector rows', open: signal => remote.connectors.watchServers(signal), ended: () => new Error('Connector stream ended') });
        (async () => {
          try {
            for await (const item of stream) {
              if (!active) return;
              const value = item.value;
              const next = { loading: false, available: Boolean(value && value.available), revision: (value && value.revision) || '', servers: value && value.available && Array.isArray(value.servers) ? value.servers : [] };
              setState(next);
              for (const resolve of waiters.current.splice(0)) resolve(next);
              item.accept();
            }
          } catch {
            if (active) {
              setState({ loading: false, available: false, revision: '', servers: [] });
              for (const resolve of waiters.current.splice(0)) resolve(null);
            }
          }
        })();
        return () => { active = false; void stream.dispose(); };
      }, [remote, epoch]);
      // 重新订阅并等待最新一行列表，供 revision 冲突后的重试使用。
      const refresh = () => new Promise(resolve => {
        waiters.current.push(resolve);
        setEpoch(value => value + 1);
      });
      return { ...state, refresh };
    }

    // 工具可见性只读一次：折叠逻辑和状态卡片共用同一份，避免两个请求互相覆盖。
    function useImaStatus(refreshTick) {
      const [tools, setTools] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      React.useEffect(() => {
        let active = true;
        (async () => {
          setBusy(true);
          try { const data = await api('/status'); if (active) setTools(data.status || null); }
          catch { if (active) setTools(null); }
          finally { if (active) setBusy(false); }
        })();
        return () => { active = false; };
      }, [refreshTick]);
      return { tools, busy };
    }

    // 版本号由 host 侧从 package.json 读，避免在 client.js 里硬编码一份。
    function useVersion() {
      const [version, setVersion] = React.useState('');
      React.useEffect(() => {
        let active = true;
        (async () => {
          try {
            const data = await api('/version');
            if (active) setVersion(typeof data.version === 'string' ? data.version : '');
          } catch { if (active) setVersion(''); }
        })();
        return () => { active = false; };
      }, []);
      return version;
    }

    function ConnectionCard({ connectors, status, onRefresh }) {
      const t = useLocale();
      const tools = status.tools;
      const busy = status.busy;
      const toolState = !tools ? 'unknown' : tools.state === 'tools-visible' ? 'ready' : tools.state === 'tools-missing' ? 'missing' : 'unknown';
      const rows = connectors.servers.filter(server => isImaName(server.name) || isImaName(server.id));
      return h('div', { style: S.section },
        h('div', { style: S.sectionHead },
          h('span', { style: S.sectionLabel }, t('status')),
          h('span', { style: { flex: 1 } }),
          refreshButton(t, busy, onRefresh)),
        h('div', { style: S.row },
          h('span', { style: { ...S.dot, background: toolState === 'ready' ? OK : toolState === 'missing' ? BAD : WARN } }),
          h('span', { style: S.grow }, toolState === 'ready' ? t('toolsReady') : toolState === 'missing' ? t('toolsMissing') : t('toolsUnknown')),
          tools && tools.ready ? h('span', { style: S.badgeSoft }, tools.ready) : null),
        connectors.loading ? h('div', { style: S.hint }, '…')
          : rows.length === 0 ? h('div', { style: S.hint }, t('noRows'))
          : rows.map(server => h('div', { key: server.id, style: S.row },
            h('span', { style: { ...S.dot, background: server.state === 'on' ? OK : server.state === 'off' ? WARN : BAD } }),
            h('span', { style: S.grow, title: server.name || server.id }, server.name || server.id),
            h('span', { style: server.state === 'on' ? S.badgeSoft : S.tag }, server.state === 'on' ? t('rowOn') : server.state === 'off' ? t('rowOff') : t('rowFailed')),
            server.state === 'failed' && server.error ? h('span', { style: S.hint, title: server.error }, server.error) : null)));
    }

    // 手动粘贴的 Cookie 可能带 `x-ima-cookie:` 前缀或整段请求头：统一取出值，并判断是否同时包含账号登录态和请求头环境字段。
    function normalizeCookieInput(text) {
      const raw = String(text || '').trim();
      if (!raw) return { cookie: '', complete: false, hasAccount: false, hasEnv: false };
      const match = raw.match(/x-ima-cookie["']?\s*[:=]\s*["']?([^\r\n"']{20,})/i);
      const cookie = (match ? match[1] : raw).trim();
      const loginKeys = new Set(['IMA-UID', 'IMA-TOKEN', 'IMA-REFRESH-TOKEN', 'UID-TYPE', 'TOKEN-TYPE', 'USER_ID']);
      const hasEnv = cookie.split(';').some(part => {
        const eq = part.indexOf('=');
        if (eq <= 0) return false;
        const key = part.slice(0, eq).trim().toUpperCase();
        const value = part.slice(eq + 1).trim();
        return value && !/^<redacted>$/i.test(value) && !loginKeys.has(key);
      });
      const hasAccount = /(?:^|;\s*)IMA-TOKEN=[^;\s]+/.test(cookie) && /(?:^|;\s*)IMA-UID=[^;\s]+/.test(cookie);
      return { cookie, complete: hasAccount && hasEnv, hasAccount, hasEnv };
    }

    // AI 提示词按当前进度拼：只带布尔状态和安全的控制台脚本；API Key / Cookie 的值永远不进对话。
    // 草稿存在 ~/.dsh 本地且全局共享，所以新对话打开面板时进度不会丢；丢的只是「AI 不知道做到哪了」，这里补上。
    function buildAiSetupPrompt({ t, form, boot, loginStarted, bridgeOk }) {
      const cookie = normalizeCookieInput(form.cookie);
      const lines = [
        t('aiProgress'),
        `${t('step1')}：${form.key.trim() ? t('stDone') : t('stTodo')}`,
        `${t('path')}：${boot.serverPath ? t('pathAuto') : t('stTodo')}`,
        `${t('client')}：${boot.clientId ? t('clientAuto') : t('stTodo')}`,
        `${t('step2')}：${loginStarted ? t('loginDone') : t('stTodo')}`,
        `${t('bridge')}：${bridgeOk ? t('bridgeOk') : t('bridgeBad')}`,
        `${t('step3')}：${cookie.complete ? t('stDone') : cookie.cookie ? t('cookieIncomplete') : t('stTodo')}`,
      ];
      let prompt = `${t('aiSetupPrompt')}\n\n${lines.join('\n')}`;
      const snippet = boot.manual && boot.manual.snippet;
      if ((!bridgeOk || !cookie.complete) && snippet) {
        prompt += `\n\n${t('aiStuck3')}\n\n${t('aiSnippetHeading')}\n\`\`\`js\n${snippet}\n\`\`\``;
      }
      return prompt;
    }

    function SetupCard({ connectors, notify, readyName, onRefresh }) {
      const t = useLocale();
      const remote = remoteOf();
      const [boot, setBoot] = React.useState({ loading: true, serverPath: '', clientId: '', bridge: null, manual: null });
      const [form, setForm] = React.useState({ key: '', path: '', client: '', cookie: '' });
      const [busy, setBusy] = React.useState('');
      const [aiBusy, setAiBusy] = React.useState(false);
      const [draftBusy, setDraftBusy] = React.useState(false);
      const [manualOpen, setManualOpen] = React.useState(false);
      const [loginStarted, setLoginStarted] = React.useState(readLoginStarted());
      const [browserBusy, setBrowserBusy] = React.useState(false);
      const [authBusy, setAuthBusy] = React.useState(false);
      // 解除成功后不等连接器流刷新，立刻收起已配置摘要并展示空白表单。
      const [removed, setRemoved] = React.useState(false);
      // 保存时缺哪一步就标红哪一步，而不是弹一个笼统的错误。
      const [blocked, setBlocked] = React.useState('');
      const startAiSetup = async () => {
        if (aiBusy) return;
        setAiBusy(true);
        try {
          const sessions = clientContext && clientContext.get('sessions');
          const uiWorkspace = clientContext && clientContext.get('uiWorkspace');
          if (!sessions || typeof sessions.create !== 'function' || typeof sessions.using !== 'function' || !uiWorkspace || typeof uiWorkspace.openSession !== 'function') {
            throw new Error(t('failed'));
          }
          const sessionId = await sessions.create({});
          const submitted = await sessions.using(sessionId, { source: 'controllerOperation' }, async reference => {
            await reference.ready;
            const prompt = buildAiSetupPrompt({ t, form, boot, loginStarted, bridgeOk: Boolean(boot.bridge && boot.bridge.extensionConnected) });
            return reference.binding.session.prompt([{ type: 'text', text: prompt }], 'queue');
          });
          if (submitted && submitted.ok === false) throw new Error(t('failed'));
          uiWorkspace.openSession(sessionId);
          notify(t('aiSetupStarted'), 'success');
        } catch (error) {
          notify((error && error.message) || t('failed'), 'danger');
        } finally {
          setAiBusy(false);
        }
      };
      const aiSetupButton = () => h('button', {
        type: 'button', style: aiBusy ? S.btn : S.btnPrimary, disabled: aiBusy, onClick: startAiSetup,
      }, aiBusy ? t('aiSetupBusy') : t('aiSetup'));
      // 卡住的那一步旁边也给一个 AI 入口；和顶部按钮走同一条通道，提示词里带当前进度。
      const aiAssistButton = () => h('button', {
        type: 'button', style: { ...S.btn, marginLeft: 6 }, disabled: aiBusy, onClick: startAiSetup,
      }, aiBusy ? t('aiAssistBusy') : t('aiAssist'));

      // 打开 IMA 登录页：走宿主内置的右侧栏浏览器（和「网页链接默认打开方式 = 应用内侧边栏」
      // 同一条路），全程不跳出 DSH；宿主没注册这个 tab 时才退回系统浏览器。
      async function openSidebarBrowser(url) {
        const read = name => (clientContext && typeof clientContext.get === 'function' ? clientContext.get(name) : null);
        const sidebarRight = read('sidebarRight');
        const sidebarRightTabs = read('sidebarRightTabs');
        const browserTabReady = !!(sidebarRightTabs && typeof sidebarRightTabs.get === 'function' && sidebarRightTabs.get('browser') !== undefined);
        if (browserTabReady && sidebarRight && typeof sidebarRight.openTab === 'function') {
          await sidebarRight.openTab('browser', { params: { url } });
          return 'sidebar';
        }
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(url, '_blank', 'noopener,noreferrer');
          return 'external';
        }
        return 'unavailable';
      }

      async function openDshBrowser() {
        if (browserBusy) return;
        setBrowserBusy(true);
        try {
          const opened = await openSidebarBrowser(IMA_LOGIN_URL);
          if (opened === 'sidebar' || opened === 'external') {
            setLoginStarted(true);
            rememberLoginStarted();
          }
          if (opened === 'sidebar') notify(t('browserNavigated'), 'success');
          else if (opened === 'external') notify(t('browserOpenedExternal'), 'info');
          else notify(t('browserUnavailable'), 'danger');
        } catch (error) {
          notify((error && error.message) || t('browserUnavailable'), 'danger');
        } finally {
          setBrowserBusy(false);
        }
      }

      // 从 DSH 内置浏览器（<webview>）的 IMA 登录页读取登录态并直接填入本机 Cookie 字段；
      // 只在本机内存/草稿里走，不上对话、不输出日志。
      async function authorizeFromBrowser() {
        if (authBusy) return;
        const found = findImaWebview();
        if (!found) { notify(t('authNoBrowser'), 'danger'); return; }
        setAuthBusy(true);
        try {
          let raw;
          try {
            raw = await found.element.executeJavaScript(IMA_WEBVIEW_PROBE, true);
          } catch { throw new Error(t('authFailed')); }
          let result = null;
          try { result = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { result = null; }
          if (!result || result.ok !== true || typeof result.cookie !== 'string') {
            const reason = result && result.error;
            notify(reason === 'login-missing' ? t('authNotLoggedIn') : reason === 'header-missing' ? t('authHeaderMissing') : t('authFailed'), 'danger');
            return;
          }
          const info = normalizeCookieInput(result.cookie);
          if (!info.complete) { notify(info.hasAccount && !info.hasEnv ? t('authHeaderMissing') : t('authNotLoggedIn'), 'danger'); return; }
          setForm(current => ({ ...current, cookie: info.cookie }));
          setBlocked('');
          setLoginStarted(true);
          rememberLoginStarted();
          notify(t('authDone'), 'success');
        } catch (error) {
          notify((error && error.message) || t('authFailed'), 'danger');
        } finally {
          setAuthBusy(false);
        }
      }

      // 草稿按钮：不做四步校验，随时把填到一半的内容记到本地后台，重开面板自动填回。
      async function persistDraft() {
        if (draftBusy) return;
        setDraftBusy(true);
        try {
          const result = await api('/draft/save', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: form.key, path: form.path || serverPath, client: form.client || clientId, cookie: form.cookie }),
          });
          if (result && result.ok === false) throw new Error(result.error || t('failed'));
          notify(t('draftSaved'), 'success');
        } catch (error) { notify((error && error.message) || t('failed'), 'danger'); }
        finally { setDraftBusy(false); }
      }
      const draftButton = () => h('button', {
        type: 'button', style: { ...S.btn, marginLeft: 8 }, disabled: draftBusy || Boolean(busy), onClick: persistDraft,
      }, draftBusy ? t('draftSaving') : t('draftSave'));
      React.useEffect(() => {
        let active = true;
        (async () => {
          try {
            // 草稿和引导数据一起取；草稿只填空位，不覆盖用户正在输入的内容。
            const [data, draftData] = await Promise.all([api('/bootstrap'), api('/draft').catch(() => ({}))]);
            if (!active) return;
            const storedDraft = (draftData && draftData.draft) || {};
            const draft = storedDraft.path === DRAFT_CLEARED ? {} : storedDraft;
            setBoot({ loading: false, serverPath: data.serverPath || '', clientId: data.clientId || '', bridge: data.bridge || null, manual: data.manual || null });
            setForm(current => ({
              ...current,
              key: current.key || draft.key || '',
              path: current.path || draft.path || data.serverPath || '',
              client: current.client || draft.client || data.clientId || '',
              cookie: current.cookie || draft.cookie || '',
            }));
          } catch { if (active) setBoot({ loading: false, serverPath: '', clientId: '', bridge: null, manual: null }); }
        })();
        return () => { active = false; };
      }, []);
      const own = connectors.servers.find(server => server.name === OWN_NAME);
      const activeOwn = removed ? undefined : own;
      React.useEffect(() => { if (removed && !own) setRemoved(false); }, [removed, own]);
      const foreign = !own && connectors.servers.some(server => isImaName(server.name) || isImaName(server.id));
      const serverPath = form.path || boot.serverPath;
      const clientId = form.client || boot.clientId;
      const bridgeOk = Boolean(boot.bridge && boot.bridge.extensionConnected);
      const [copied, setCopied] = React.useState(false);
      const cookieState = normalizeCookieInput(form.cookie);
      async function copySnippet() {
        const text = (boot.manual && boot.manual.snippet) || '';
        if (!text) return;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
          else throw new Error('clipboard unavailable');
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch { notify(t('failed'), 'danger'); }
      }
      const field = (name, label, secret, placeholder) => h('label', { style: S.field }, label,
        h('input', { type: secret ? 'password' : 'text', autoComplete: 'off', value: form[name], placeholder: placeholder || '', onChange: event => setForm({ ...form, [name]: event.target.value }), style: S.input }));
      async function save(event) {
        event.preventDefault();
        if (busy) return;
        if (!form.key.trim()) { setBlocked('key'); return; }
        if (!serverPath) { setBlocked('path'); return; }
        if (!clientId) { setBlocked('client'); return; }
        const cookieInfo = normalizeCookieInput(form.cookie);
        if (!cookieInfo.cookie) { setBlocked('cookie'); return; }
        if (!cookieInfo.complete) { setBlocked('cookie'); notify(t('cookieIncomplete'), 'danger'); return; }
        setBlocked('');
        if (!remote || !remote.connectors || !connectors.available || !connectors.revision) { notify(t('failed'), 'danger'); return; }
        setBusy('save');
        const env = [['IMA_CLIENT_ID', clientId], ['IMA_API_KEY', form.key.trim()], ['IMA_COOKIE', cookieInfo.cookie]]
          .filter(([, value]) => value)
          .map(([key, value]) => ({ key, value, secret: true }));
        const draft = { name: OWN_NAME, transport: 'stdio', url: '', headers: [], command: 'node', args: [serverPath], env, cwd: '', auth: 'none', token: '', clientId: '', scope: '' };
        try {
          const result = await remote.connectors.saveServer(draft, connectors.revision, activeOwn ? activeOwn.id : undefined);
          const failure = remoteFailure(result);
          if (failure) notify(failure === t('failed') ? t('failed') : `${t('failed')}：${failure}`, 'danger');
        } catch (error) { notify(error && error.message ? `${t('failed')}：${error.message}` : t('failed'), 'danger'); }
        finally { setBusy(''); }
      }
      // 一次清除：删掉 ima-plugin 连接（连同 DSH 保存的凭据引用）和本地草稿，回到初始配置表单。
      async function removeOwn() {
        if (busy || !own || !remote || !remote.connectors || !connectors.available || !connectors.revision) { notify(t('failed'), 'danger'); return; }
        setBusy('remove');
        try {
          let revision = connectors.revision;
          let result = await remote.connectors.removeServer(own.id, revision);
          // 原生 remote 用 { ok:false, error } 返回冲突，不抛异常；列表刚变过时自动取新 revision 重试。
          for (let attempt = 0; attempt < 2 && result && result.ok === false && result.error && result.error.code === 'connectors/conflict'; attempt++) {
            if (typeof connectors.refresh !== 'function') break;
            const fresh = await Promise.race([
              connectors.refresh(),
              new Promise(resolve => setTimeout(() => resolve(null), 1500)),
            ]);
            if (!fresh || !fresh.available || !fresh.revision || fresh.revision === revision) break;
            revision = fresh.revision;
            result = await remote.connectors.removeServer(own.id, revision);
          }
          const failure = remoteFailure(result);
          if (failure) { notify(failure === t('failed') ? t('removeFailed') : `${t('removeFailed')}：${failure}`, 'danger'); return; }
          let localError = '';
          try {
            try {
              const cleared = await api('/draft/clear', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
              if (cleared && cleared.ok === false) throw new Error(cleared.error || t('failed'));
            } catch (clearError) {
              // 兼容仍在运行旧版宿主进程的窗口：覆盖掉草稿里的旧 API Key / Cookie，新客户端打开时会当作空草稿。
              const tombstone = await api('/draft/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: DRAFT_CLEARED }) });
              if (tombstone && tombstone.ok === false) throw clearError;
            }
          } catch (error) { localError = (error && error.message) || t('failed'); }
          forgetLoginStarted();
          setRemoved(true);
          setLoginStarted(false);
          setForm({ key: '', path: boot.serverPath || '', client: boot.clientId || '', cookie: '' });
          setBlocked('');
          setManualOpen(false);
          setCopied(false);
          if (typeof onRefresh === 'function') onRefresh();
          if (localError) notify(`${t('localClearFailed')}：${localError}`, 'danger');
          else notify(t('removeSetupDone'), 'success');
        } catch (error) {
          const detail = error && error.message;
          notify(detail ? `${t('removeFailed')}：${detail}` : t('removeFailed'), 'danger');
        }
        finally { setBusy(''); }
      }
      // 已经有能用的 IMA 连接时不要在这里再建一条（会多出一条重复连接），只留一句说明。
      if (readyName && readyName !== OWN_NAME) {
        return h('div', { style: S.section },
          h('div', { style: S.sectionHead }, h('span', { style: S.sectionLabel }, t('setup')), aiSetupButton()),
          h('div', { style: S.hint }, t('readyNote').replace('{name}', readyName)));
      }
      // 分步引导：每步一行，左边序号（做完变 ✓），右边状态胶囊；保存时缺哪步就标红哪步。
      const stepChip = state => h('span', { style: state === 'done' ? S.chipDone : state === 'doing' ? S.chipDoing : state === 'blocked' ? S.chipBlocked : S.chipTodo },
        state === 'done' ? t('stDone') : state === 'doing' ? t('stDoing') : state === 'blocked' ? t('stBlocked') : t('stTodo'));
      const stepRow = (index, state, title, body) => h('div', { style: index === 1 ? S.stepFirst : S.step },
        h('span', { style: S.stepBadge(state === 'done') }, state === 'done' ? '✓' : String(index)),
        h('div', { style: S.stepMain },
          h('div', { style: S.stepHead },
            h('span', { style: S.stepTitle }, title),
            h('span', { style: { flex: 1 } }),
            stepChip(state)),
          body));
      // 已经保存过自己的连接：默认只显示「已配置」，不再摆一堆空输入框让人以为没配过。
      if (activeOwn) {
        return h('div', { style: S.section },
          h('div', { style: S.sectionHead }, h('span', { style: S.sectionLabel }, t('setup'))),
          h('div', { style: S.hint }, t('configuredNote').replace('{name}', activeOwn.name || OWN_NAME)),
          stepRow(1, 'done', t('step1'), h('div', { style: S.stepHint }, t('configuredStep1'))),
          stepRow(2, 'done', t('step2'), h('div', { style: S.stepHint }, t('configuredStep2'))),
          stepRow(3, 'done', t('step3'), h('div', { style: S.stepHint }, t('configuredStep3'))),
          stepRow(4, 'done', t('step4'),
            h('div', null,
              h('div', { style: { ...S.hint, marginBottom: 6 } }, t('removeSetupHint')),
              h('button', { type: 'button', style: S.btn, disabled: busy === 'remove', onClick: removeOwn }, busy === 'remove' ? t('removing') : t('removeSetup')))));
      }
      const step1Ok = Boolean(form.key.trim()) && Boolean(serverPath) && Boolean(clientId);
      const cookieOk = cookieState.complete;
      const state1 = step1Ok ? 'done' : (blocked === 'key' || blocked === 'path' || blocked === 'client') ? 'blocked' : 'todo';
      const state2 = cookieOk ? 'done' : loginStarted ? 'doing' : 'todo';
      const state3 = cookieOk ? 'done' : blocked === 'cookie' ? 'blocked' : 'todo';
      const state4 = activeOwn ? 'done' : busy === 'save' ? 'doing' : 'todo';
      return h('div', { style: S.section },
        h('div', { style: S.sectionHead }, h('span', { style: S.sectionLabel }, t('setup')), aiSetupButton()),
        h('div', { style: S.hint }, t('setupHint')),
        foreign ? h('div', { style: { ...S.warnBox, ...S.hint } }, t('foreign'))
          : h('form', { onSubmit: save },
            stepRow(1, state1, t('step1'),
              h('div', null,
                h('label', { style: S.field }, t('key'), h('input', { type: 'password', autoComplete: 'off', value: form.key, placeholder: t('keyHint'), onChange: event => { setForm({ ...form, key: event.target.value }); setBlocked(''); }, style: S.input })),
                h('div', { style: S.hint },
                  // 开放平台的「获取 API Key」按钮会唤起 IMA 桌面客户端；侧栏 webview 无法完成这种外部协议跳转，
                  // 所以这个页面固定交给系统默认浏览器打开。登录页仍使用 DSH 内置浏览器。
                  h('a', { href: IMA_API_KEY_URL, target: '_blank', rel: 'noopener noreferrer', style: S.link }, t('keyLink'))),
                // 识别结果回来之前不显示路径和 Client ID，避免用户看到一堆用不上的字段。
                // 自动识别提示展示实际生效值（草稿里改过的路径/Client ID 优先于引导探测值）。
                boot.loading ? null : h('div', null,
                  serverPath ? h('div', { style: S.hint }, `${t('pathAuto')}：${serverPath}`) : h('div', null, field('path', t('path'), false), h('div', { style: S.hint }, t('pathHint'))),
                  clientId ? h('div', { style: S.hint }, `${t('clientAuto')}：${clientId}`) : field('client', t('client'), true),
                  draftButton()))),
            stepRow(2, state2, t('step2'),
              h('div', null,
                h('div', { style: S.stepHint }, loginStarted ? t('step2Doing') : t('step2Hint')),
                cookieOk ? h('span', { style: S.badgeSoft }, t('captured')) : null,
                h('button', { type: 'button', style: S.btnPrimary, disabled: browserBusy, onClick: openDshBrowser }, browserBusy ? t('browserOpening') : t('openBrowser')))),
            stepRow(3, state3, t('step3'),
              h('div', null,
                h('div', { style: S.stepHint }, t('step3Hint')),
                cookieOk ? h('span', { style: S.badgeSoft }, t('captured')) : null,
                cookieOk ? null : h('div', { style: { ...S.row, marginTop: 4 } },
                  h('button', { type: 'button', style: S.btnPrimary, disabled: authBusy, onClick: authorizeFromBrowser }, authBusy ? t('authBusy') : t('authFromBrowser')),
                  aiAssistButton()),
                h('button', { type: 'button', style: { ...S.btn, marginTop: 8 }, onClick: () => setManualOpen(!manualOpen), 'aria-expanded': manualOpen }, manualOpen ? '▾ ' : '▸ ', t('cookieManual')),
                manualOpen ? h('div', null,
                  h('div', { style: S.stepHint }, t('step3Manual')),
                  (boot.manual && boot.manual.snippet)
                    ? h('div', null,
                      h('div', { style: { ...S.hint, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, lineHeight: 1.5, maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all', padding: 8, borderRadius: 6, background: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,0.08))' } }, boot.manual.snippet),
                      h('div', { style: S.row },
                        h('button', { type: 'button', style: S.btn, onClick: copySnippet }, copied ? t('copiedSnippet') : t('copySnippet'))))
                    : h('div', { style: S.hint }, t('snippetMissing')),
                  h('label', { style: S.field }, t('cookie'),
                    h('textarea', { rows: 3, value: form.cookie, onChange: event => { setForm({ ...form, cookie: event.target.value }); setBlocked(''); }, style: S.textarea })),
                  form.cookie.trim() && !cookieState.complete ? h('div', { style: { ...S.hint, color: BAD } }, t('cookieIncomplete')) : null,
                  draftButton()) : null)),
            stepRow(4, state4, t('step4'),
              h('div', null,
                h('div', { style: S.stepHint }, t('step4Hint')),
                h('button', { type: 'submit', style: S.btnPrimary, disabled: Boolean(busy) }, busy === 'save' ? t('saving') : t('save')),
                blocked ? h('div', { style: { ...S.hint, marginTop: 6 } }, t('blockedHint')) : null))));
    }

    // 连接状态 + 连接配置合成一张可折叠卡片：连上了就只留一行摘要。
    function ConnectionBlock({ connectors, notify, status, onRefresh }) {
      const t = useLocale();
      const own = connectors.servers.find(server => server.name === OWN_NAME);
      const ownOn = Boolean(own && own.state === 'on');
      const readyName = status.tools && status.tools.ready ? status.tools.ready : '';
      const healthy = ownOn || Boolean(readyName);
      const [toggled, setToggled] = React.useState(null);
      const expanded = toggled === null ? !healthy : toggled;
      const summary = connectors.loading || status.busy ? '…'
        : ownOn ? `${own.name} · ${t('rowOn')}`
          : readyName ? `${readyName} · ${t('toolsReady')}` : t('noRows');
      return h('div', { style: S.card },
        h('button', { type: 'button', style: S.cardHead, onClick: () => setToggled(!expanded), 'aria-expanded': expanded },
          h('span', { style: S.caret }, expanded ? '▾' : '▸'),
          h('span', null, t('connection')),
          h('span', { style: S.cardSummary, title: summary }, summary)),
        expanded ? h('div', null,
          h(ConnectionCard, { connectors, status, onRefresh }),
          h(SetupCard, { connectors, notify, readyName, onRefresh })) : null);
    }

    const GROUPS = [
      { key: 'own', label: 'kbOwn', color: '#2f6fed' },
      { key: 'shared', label: 'kbShared', color: '#12a150' },
      { key: 'subscribed', label: 'kbSubscribed', color: '#d97706' },
      { key: 'other', label: 'kbOther', color: '#8a8a8a' },
    ];

    function KnowledgeList({ threadId, notify, refreshTick }) {
      const t = useLocale();
      const [state, setState] = React.useState({ loading: true, items: [], error: '' });
      const [selected, setSelected] = React.useState([]);
      const [selectionStatus, setSelectionStatus] = React.useState({ threadId: '', state: 'loading' });
      const [saving, setSaving] = React.useState(false);
      const [tick, setTick] = React.useState(0);
      const listOf = data => (Array.isArray(data && data.selections) ? data.selections : (data && data.selection ? [data.selection] : []));
      React.useEffect(() => {
        let active = true;
        setState({ loading: true, items: [], error: '' });
        (async () => {
          try {
            const data = await api('/knowledge-bases');
            if (!active) return;
            if (!data.ok) { setState({ loading: false, items: [], error: data.error || translator()('kbError') }); return; }
            setState({ loading: false, items: Array.isArray(data.items) ? data.items : [], error: '' });
          } catch (error) {
            if (active) setState({ loading: false, items: [], error: (error && error.message) || translator()('kbError') });
          }
        })();
        return () => { active = false; };
      }, [tick, refreshTick]);
      React.useEffect(() => {
        let active = true;
        setSelectionStatus({ threadId, state: 'loading' });
        if (!threadId) return () => { active = false; };
        (async () => {
          try {
            const data = await api('/selection?threadId=' + encodeURIComponent(threadId));
            if (!data.ok || data.threadId !== threadId) throw new Error('Selection identity mismatch');
            if (active) { setSelected(listOf(data)); setSelectionStatus({ threadId, state: 'ready' }); }
          } catch { if (active) { setSelected([]); setSelectionStatus({ threadId, state: 'error' }); } }
        })();
        return () => { active = false; };
      }, [threadId, tick, refreshTick]);
      // 只传后端认的字段，id 用面板里的主键（优先 cookie 侧那个）。
      const selectionOf = item => ({
        knowledgeBaseId: item.id,
        askId: item.askId || null,
        openapiId: item.openapiId || '',
        title: item.title,
        kind: item.kind,
        docs: item.docs,
        updated: item.updated,
        creator: item.creator,
      });
      // 服务端回来的选中项可能只有 knowledgeBaseId/askId，没有 id；统一取一个可比的键。
      const idOf = entry => (entry ? (entry.id || entry.knowledgeBaseId || entry.askId || '') : '');
      const ready = Boolean(threadId) && selectionStatus.threadId === threadId && selectionStatus.state === 'ready';
      const visibleSelected = ready ? selected : [];
      const selectedIds = new Set(visibleSelected.map(idOf).filter(Boolean));
      async function submit(next) {
        if (saving || !ready) return;
        const previous = selected;
        setSaving(true);
        setSelected(next);
        try {
          const data = await api('/selection/set', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threadId: threadId || '', selections: next }) });
          if (data.ok && data.threadId === threadId) setSelected(listOf(data));
          else { setSelected(previous); notify(data.error || t('failed'), 'danger'); }
        } catch (error) { setSelected(previous); notify((error && error.message) || t('failed'), 'danger'); }
        finally { setSaving(false); }
      }
      const toggle = item => submit(selectedIds.has(item.id) ? selected.filter(entry => idOf(entry) !== item.id) : [...selected, selectionOf(item)]);
      const setGroup = items => {
        const ids = new Set(items.map(item => item.id));
        const rest = selected.filter(entry => !ids.has(idOf(entry)));
        const allIn = items.every(item => selectedIds.has(item.id));
        submit(allIn ? rest : [...rest, ...items.filter(item => !selectedIds.has(item.id)).map(selectionOf)]);
      };
      const allSelected = state.items.length > 0 && state.items.every(item => selectedIds.has(item.id));
      const setAll = () => submit(allSelected ? [] : state.items.map(selectionOf));
      const meta = item => [item.creator, item.docs === null || item.docs === undefined ? '' : `${item.docs} ${t('docs')}`, item.updated].filter(Boolean).join(' · ');
      const names = visibleSelected.map(entry => entry.title).filter(Boolean);
      const bannerTitle = !ready ? (selectionStatus.state === 'error' ? t('kbError') : t('kbLoading')) : visibleSelected.length
        ? `${t('selected')}（${visibleSelected.length}）：${names.length > 4 ? names.slice(0, 4).join('、') + '…' : names.join('、')}`
        : t('noneTitle');
      return h('div', { style: S.section },
        h('div', { style: S.sectionHead },
          h('span', { style: S.sectionLabel }, t('kb')),
          h('span', { style: { flex: 1 } }),
          state.items.length ? h('button', { type: 'button', style: S.linkBtn, disabled: saving || !ready, onClick: setAll }, allSelected ? t('clearAll') : t('selectAll')) : null,
          refreshButton(t, state.loading, () => setTick(tick + 1))),
        h('div', { style: S.hint }, t('kbHint')),
        h('div', { style: visibleSelected.length ? S.bannerOn : S.bannerOff },
          h('div', { style: S.bannerTitle }, bannerTitle),
          ready ? h('div', { style: S.bannerHint }, visibleSelected.length ? t('selectedHint') : t('noneHint')) : null,
          ready && visibleSelected.some(entry => !entry.askId) ? h('div', { style: S.warnBox, role: 'alert' }, t('askIdMissing')) : null),
        state.loading ? h('div', { style: S.hint }, t('kbLoading'))
          : state.error ? h('div', { style: { ...S.errorBox, ...S.hint } }, state.error)
          : state.items.length === 0 ? h('div', { style: S.hint }, t('kbEmpty'))
          : GROUPS.map((group, index) => {
            const items = state.items.filter(item => item.kind === group.key);
            if (items.length === 0) return null;
            const groupAll = items.every(item => selectedIds.has(item.id));
            // 第一个板块不画横线，其余板块之间用横线隔开；条目整体挂在竖线下面。
            return h('div', { key: group.key, style: index === 0 ? S.groupFirst : S.groupBlock },
              h('div', { style: S.groupHead },
                h('span', { style: { ...S.groupBar, background: group.color } }),
                h('span', { style: S.groupLabel }, t(group.label)),
                h('span', { style: S.groupCount }, String(items.length)),
                h('span', { style: { flex: 1 } }),
                h('button', { type: 'button', style: S.linkBtn, disabled: saving || !ready, onClick: () => setGroup(items) }, groupAll ? t('groupClear') : t('groupAll'))),
              h('div', { style: S.groupBody },
                items.map(item => {
                const isOn = selectedIds.has(item.id);
                // 多选语义：点一行即勾选或取消；右侧是方框勾，不放按钮。
                return h('div', {
                  key: item.id,
                  role: 'checkbox',
                  'aria-checked': isOn,
                  title: item.title,
                  style: isOn ? { ...S.item(true), ...S.itemSelected } : S.item(false),
                  'aria-disabled': saving || !ready,
                  onClick: () => { if (!saving && ready) toggle(item); },
                },
                  h('div', { style: S.itemMain },
                    h('div', { style: S.itemTitle }, item.title),
                    meta(item) ? h('div', { style: S.itemMeta }, meta(item)) : null),
                  h('span', { style: isOn ? S.checkboxOn : S.checkbox, 'aria-hidden': true }, isOn ? '✓' : null));
                })));
          }));
    }

    // 面板抛错会渲染成空白，所以把失败显式显示出来。
    function makeBoundary() {
      const Base = React && typeof React.Component === 'function' ? React.Component : function Base() {};
      try {
        return class PanelBoundary extends Base {
          constructor(props) { super(props); this.state = { error: null }; }
          static getDerivedStateFromError(error) { return { error }; }
          render() {
            if (this.state && this.state.error) {
              const error = this.state.error;
              return h('div', { role: 'alert', style: { padding: '16px 12px', color: 'var(--dsw-alias-label-primary,#222)' } },
                h('div', { style: { fontWeight: 600, marginBottom: 6 } }, translator()('crashed')),
                h('pre', { style: S.pre }, String((error && (error.stack || error.message)) || error)));
            }
            return this.props && this.props.children;
          }
        };
      } catch { return null; }
    }
    const PanelBoundary = makeBoundary();

    function PanelIcon({ size }) {
      return h('svg', { xmlns: 'http://www.w3.org/2000/svg', width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M9 7h14a4 4 0 0 1 4 4v18H12a3 3 0 0 1-3-3V7Z', fill: 'none', stroke: 'currentColor', strokeWidth: 2.5, strokeLinejoin: 'round' }),
        h('path', { d: 'M12 24h15M14 12h8M14 16h8M14 20h5', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }));
    }

    function Panel() {
      const t = useLocale();
      const connectors = useConnectors();
      const threadId = useThreadId();
      const threadTitle = useThreadTitle(threadId);
      const version = useVersion();
      const [toast, setToast] = React.useState(null);
      const [tick, setTick] = React.useState(0);
      const status = useImaStatus(tick);
      const notify = (msg, kind) => { setToast({ msg, kind: kind || 'ok' }); };
      const body = h('div', { style: S.root },
        toast ? h('div', { style: { ...S.toast, background: toast.kind === 'danger' ? BAD : OK } }, toast.msg) : null,
        h('div', { style: S.head },
          h('span', { style: S.title }, t('title')),
          version ? h('span', { style: S.versionTag }, 'v' + version) : null,
          h('span', { style: { flex: 1 } }),
          refreshButton(t, connectors.loading, () => setTick(tick + 1))),
        h('div', { style: S.threadLine, title: threadId || '' }, threadId ? `${t('thread')}：${threadTitle || shortId(threadId)}` : t('threadUnknown')),
        h(ConnectionBlock, { connectors, notify, status, onRefresh: () => setTick(tick + 1) }),
        h(KnowledgeList, { key: threadId || 'no-conversation', threadId, notify, refreshTick: tick }));
      return PanelBoundary ? h(PanelBoundary, null, body) : body;
    }
    const PanelSafe = () => (PanelBoundary ? h(PanelBoundary, null, h(Panel)) : h(Panel));

    // `ctx.remote.<name>` 是懒解析命名空间，每个点路径都要写进 inject，
    // 否则一访问就抛 "cannot get property ... without inject"，面板直接空白。
    return { inject: ['slots', 'locale', 'layout', 'remote', 'remote.connectors', 'sidebarRight'], apply(ctx) {
      const reg = { inject: ['slots', 'locale', 'layout', 'remote', 'remote.connectors', 'sidebarRight'] };
      localeService = ctx.locale;
      clientContext = ctx;
      try {
        panelBridge.mounted = () => {
          const sr = (ctx && ctx.sidebarRight) || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
          return sr && sr.mounted ? sr.mounted : null;
        };
        reg.mounted = 'ok';
      } catch (error) { reg.mounted = 'ERR ' + String(error && error.message || error); }

      ctx.effect(() => ctx.locale.register(NS, dictionaries));

      // 右侧栏页签：和 connector-suite 同一套注册方式，跟随当前对话显示。
      try {
        ctx.inject(['sidebarRightTabs'], scope => {
          scope.effect(() => scope.sidebarRightTabs.register({
            id: TAB_ID, kind: 'ima-guide', title: () => translator()('panel'),
            guide: [{ id: 'open', order: 91, title: () => translator()('panel') }],
          }), 'ima-guide.right.type');
          scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
            name: 'sidebar.right.pane.tab', key: TAB_ID,
          }, PanelSafe)), 'ima-guide.right.body');
        });
        reg.rightTab = 'ok';
      } catch (error) { reg.rightTab = 'ERR ' + String(error && error.message || error); }

      try {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, PanelSafe));
        reg.main = 'ok';
      } catch (error) { reg.main = 'ERR ' + String(error && error.message || error); }

      try {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 35, label: () => translator()('panel'), locale: NS }, PanelIcon));
        reg.panellist = 'ok';
      } catch (error) { reg.panellist = 'ERR ' + String(error && error.message || error); }

      // 自检：侧栏图标点了要能打开主面板，main 槽里必须有同名 key。
      try {
        reg.mainRegistered = ctx.slots.entries('main').some(entry => entry.options && entry.options.key === PANEL_ID);
      } catch (error) { reg.mainCheck = 'ERR ' + String(error && error.message || error); }

      diag({ apply: reg });
    } };
  },
});
