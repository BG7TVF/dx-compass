/**
 * 管理员登录弹层与会话状态。
 *
 * 读接口保持公开，所以只有进入设置页 / 设备页或写操作返回 401 时才需要登录。
 * 会话本身是 HttpOnly Cookie，前端不保存任何 token。
 */
import {getJson, postJson, setUnauthorizedHandler} from '../../shared/core/transport.mjs';
import {$} from '../ui.mjs';

export function createAuth(ctx) {
    const state = {authenticated: false, user: null, setupRequired: false, ready: false};
    const changeListeners = new Set();
    const loginListeners = new Set();
    let pendingResolve = null;

    const t = (key, params) => ctx.t(key, params);

    function emitChange() {
        changeListeners.forEach(listener => {
            try { listener(state); } catch (error) { /* 不让一个监听器打断其它页面 */ }
        });
    }

    function emitLogin() {
        loginListeners.forEach(listener => {
            try { listener(state); } catch (error) { /* 同上 */ }
        });
    }

    function applyLanguage() {
        const title = $('#authTitle');
        if (title) title.textContent = t('auth.title');
        const hint = $('#authHint');
        if (hint) hint.textContent = t('auth.hint');
        const userLabel = $('#authUserLabel');
        if (userLabel) userLabel.textContent = t('auth.username');
        const passLabel = $('#authPassLabel');
        if (passLabel) passLabel.textContent = t('auth.password');
        const submit = $('#authSubmit');
        if (submit) submit.textContent = t('auth.login');
        const cancel = $('#authCancel');
        if (cancel) cancel.textContent = t('cancel');
        renderMenu();
    }

    function renderMenu() {
        const button = $('#btnAuth');
        if (!button) return;
        button.textContent = state.authenticated ? t('auth.logout') : t('auth.login');
        button.title = state.authenticated && state.user
            ? t('auth.signedInAs', {user: state.user})
            : t('auth.login');
    }

    function showError(message) {
        const box = $('#authError');
        if (!box) return;
        box.textContent = message || '';
        box.classList.toggle('hidden', !message);
    }

    function openModal(options = {}) {
        const overlay = $('#authOverlay');
        if (!overlay) return;
        applyLanguage();
        showError(options.expired ? t('auth.expired')
            : state.setupRequired ? t('auth.notConfigured') : '');
        const user = $('#authUser');
        if (user) {
            user.value = state.user || '';
            if (!user.value) user.value = 'admin';
        }
        const pass = $('#authPass');
        if (pass) pass.value = '';
        overlay.classList.remove('hidden');
        if (user) user.focus();
        if (pass && user && user.value) pass.focus();
    }

    function closeModal(result = false) {
        const overlay = $('#authOverlay');
        if (overlay) overlay.classList.add('hidden');
        showError('');
        if (pendingResolve) {
            const resolve = pendingResolve;
            pendingResolve = null;
            resolve(result);
        }
    }

    function isAuthenticated() {
        return state.authenticated === true;
    }

    /** 需要登录时弹层并返回 Promise<boolean>；已登录直接放行。 */
    function requireAuth() {
        if (isAuthenticated()) return Promise.resolve(true);
        openModal();
        return new Promise(resolve => { pendingResolve = resolve; });
    }

    async function refresh() {
        try {
            const data = await getJson('/api/auth/status');
            state.authenticated = Boolean(data && data.authenticated);
            state.user = data && data.user ? data.user : null;
            state.setupRequired = Boolean(data && data.setupRequired);
        } catch (error) {
            state.authenticated = false;
            state.user = null;
        }
        state.ready = true;
        renderMenu();
        emitChange();
        return {...state};
    }

    async function submit(event) {
        if (event) event.preventDefault();
        const user = $('#authUser');
        const pass = $('#authPass');
        const submitButton = $('#authSubmit');
        const username = user ? user.value.trim() : '';
        const password = pass ? pass.value : '';
        if (!username || !password) {
            showError(t('auth.invalid'));
            return;
        }
        if (submitButton) submitButton.disabled = true;
        try {
            const result = await postJson('/api/auth/login', {username, password});
            state.authenticated = true;
            state.user = result && result.user ? result.user : username;
            state.setupRequired = false;
            renderMenu();
            emitChange();
            closeModal(true);
            emitLogin();
        } catch (error) {
            if (error && error.status === 503) {
                state.setupRequired = true;
                showError(t('auth.notConfigured'));
            } else if (error && error.status === 429) {
                showError(t('auth.tooMany'));
            } else {
                showError(t('auth.invalid'));
                if (pass) {
                    pass.value = '';
                    pass.focus();
                }
            }
        } finally {
            if (submitButton) submitButton.disabled = false;
        }
    }

    async function logout() {
        try { await postJson('/api/auth/logout'); } catch (error) { /* 本地也要清掉登录态 */ }
        state.authenticated = false;
        state.user = null;
        renderMenu();
        emitChange();
        closeModal(false);
    }

    function onChange(listener) {
        if (typeof listener === 'function') changeListeners.add(listener);
    }

    function onLogin(listener) {
        if (typeof listener === 'function') loginListeners.add(listener);
    }

    function bind() {
        const overlay = $('#authOverlay');
        const form = $('#authForm');
        const cancel = $('#authCancel');
        const button = $('#btnAuth');
        if (form) form.addEventListener('submit', submit);
        if (cancel) cancel.addEventListener('click', () => closeModal(false));
        if (overlay) overlay.addEventListener('click', event => { if (event.target === overlay) closeModal(false); });
        if (button) button.addEventListener('click', () => {
            if (state.authenticated) void logout();
            else openModal();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && overlay && !overlay.classList.contains('hidden')) closeModal(false);
        });
        setUnauthorizedHandler(() => {
            if (state.authenticated) {
                state.authenticated = false;
                state.user = null;
                renderMenu();
                emitChange();
            }
            openModal({expired: true});
        });
        applyLanguage();
    }

    return {
        bind,
        refresh,
        requireAuth,
        isAuthenticated,
        applyLanguage,
        openModal,
        closeModal,
        logout,
        onChange,
        onLogin,
        get state() { return {...state}; }
    };
}
