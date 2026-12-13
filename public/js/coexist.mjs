/* 多日志软件共存冲突横幅。
 * flow 的 Route N1MM UDP 第 5 口在冲突起/止与每 5s 节流点广播 loggerCoexist 事件，
 * 这里把它渲染成持久横幅；冲突解除（多余软件关闭后约 30s）自动收起。
 * 谱系名来自报文自带字段，一律走 textContent，防 HTML 注入。 */

let banner = null;

function ensureBanner() {
    if (banner && banner.isConnected) return banner;
    banner = document.createElement('div');
    banner.id = 'coexistBanner';
    banner.setAttribute('role', 'alert');
    banner.style.cssText = 'position:fixed;left:50%;bottom:64px;transform:translateX(-50%);' +
        'z-index:9999;max-width:min(92vw,720px);padding:10px 16px;border-radius:10px;' +
        'font-size:14px;line-height:1.6;background:#8b1e1e;color:#fff;' +
        'box-shadow:0 4px 18px rgba(0,0,0,.45);display:none;pointer-events:none;';
    document.body.appendChild(banner);
    return banner;
}

export function handleLoggerCoexist(message, t) {
    const el = ensureBanner();
    const conflicts = (message && Array.isArray(message.conflict)) ? message.conflict : [];
    if (!conflicts.length) {
        el.style.display = 'none';
        return;
    }
    const rejected = (message.sources || [])
        .filter(source => conflicts.includes(source.name))
        .reduce((sum, source) => sum + (source.rejected || 0), 0);
    const action = message.mode === 'alert'
        ? t('coexist.alert')
        : t('coexist.block', {n: rejected});
    el.textContent = t('coexist.banner', {
        primary: message.primary || t('coexist.unknown'),
        others: conflicts.join(t('coexist.sep')),
        action
    });
    el.style.display = 'block';
}
