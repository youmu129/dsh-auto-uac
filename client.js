/**
 * dsh-auto-uac Client half: the elevation switch row in General Settings'
 * display group, beside the default permission row. Talks to the Host over
 * same-origin authenticated routes (/admin-uac/*). Own markup and styles;
 * host theme tokens only.
 */
window.__ModuleLoader__.load({
  id: 'dsh-auto-uac',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const EN = {
      title: 'Admin elevation (admin_pwsh)',
      off: 'Off. Turning it on shows one UAC prompt; while on, admin_pwsh runs as administrator without further prompts.',
      starting: 'Waiting for the UAC confirmation — click Yes in the prompt.',
      on: 'On. admin_pwsh is ready; calls run elevated without UAC.',
      risk: 'While on, any process of this Windows user can reach the elevation broker. Turn it off when finished.',
      errorHint: 'Turn the switch off and on again to retry (one UAC).',
      switchLabel: 'Admin elevation',
    };
    const ZH = {
      title: '管理员提权（admin_pwsh）',
      off: '已关闭。开启时弹出一次 UAC 确认；开启期间 admin_pwsh 以管理员权限执行，不再弹窗。',
      starting: '等待 UAC 确认——请在弹窗中点击「是」。',
      on: '已开启。admin_pwsh 就绪，调用直接以管理员权限执行，免 UAC。',
      risk: '开启期间，本 Windows 用户的任何进程都可访问提权 broker；用完请关闭。',
      errorHint: '关闭再打开开关可重试（一次 UAC）。',
      switchLabel: '管理员提权',
    };

    const CSS = `
.auac-row { display: flex; align-items: center; gap: 8px; padding: 16px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.auac-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; padding-right: 48px; }
@media (max-width: 767px) { .auac-text { padding-right: 16px; } }
.auac-title { font-size: 14px; font-weight: 400; line-height: 22px; color: var(--dsw-alias-label-primary); }
.auac-desc { font-size: 12px; font-weight: 400; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.auac-desc.auac-error { color: var(--dsw-alias-state-error-primary); }
.auac-risk { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-warn-primary); }
.auac-switch { flex: none; position: relative; width: 40px; height: 22px; padding: 0; border: none; border-radius: 11px; background: var(--dsw-alias-border-l2); cursor: pointer; transition: background 120ms ease; }
.auac-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.auac-switch:disabled { cursor: default; opacity: 0.6; }
.auac-switch:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.auac-thumb { position: absolute; top: 2px; left: 2px; width: 18px; height: 18px; border-radius: 50%; background: var(--dsw-alias-bg-base); transition: transform 120ms ease; }
.auac-switch[aria-checked='true'] .auac-thumb { transform: translateX(18px); }
`;

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind('auto-uac.settings');
        ctx.effect(() => {
          const offs = [
            ctx.locale.register('auto-uac.settings', 'en', EN),
            ctx.locale.register('auto-uac.settings', 'zh', ZH),
          ];
          return () => { for (const off of offs) off(); };
        }, 'auto-uac locale');

        function AdminUacRow() {
          React.useSyncExternalStore(ctx.locale.subscribe, ctx.locale.getSnapshot);
          const [view, setView] = React.useState(null);
          const [busy, setBusy] = React.useState(false);

          const refresh = React.useCallback(async () => {
            try {
              const res = await fetch('/admin-uac/state', { credentials: 'same-origin' });
              if (res.ok) setView(await res.json());
            } catch { /* host unreachable; keep last view */ }
          }, []);

          React.useEffect(() => {
            void refresh();
            const timer = setInterval(() => void refresh(), 2000);
            return () => clearInterval(timer);
          }, [refresh]);

          const state = view?.state ?? 'off';
          const checked = state === 'on' || state === 'starting';
          // While starting, the switch stays operable so the user can cancel
          // a pending UAC wait from the UI (the host aborts the readiness poll).
          const disabled = busy || view === null;

          const toggle = React.useCallback(async () => {
            if (disabled) return;
            setBusy(true);
            try {
              const res = await fetch(checked ? '/admin-uac/disable' : '/admin-uac/enable', {
                method: 'POST', credentials: 'same-origin',
              });
              if (res.ok) setView(await res.json());
            } catch { /* surfaced by the next poll */ }
            setBusy(false);
            void refresh();
          }, [checked, disabled, refresh]);

          let desc;
          let descClass = 'auac-desc';
          if (state === 'starting') desc = t('starting');
          else if (state === 'on') desc = `${t('on')}${view?.pid != null ? ` (broker PID ${view.pid})` : ''}`;
          else if (state === 'error') { desc = `${view?.error ?? ''} ${t('errorHint')}`.trim(); descClass = 'auac-desc auac-error'; }
          else desc = t('off');

          return h(React.Fragment, null,
            h('style', null, CSS),
            h('div', { className: 'auac-row' },
              h('div', { className: 'auac-text' },
                h('div', { className: 'auac-title' }, t('title')),
                h('div', { className: descClass, role: state === 'error' ? 'alert' : undefined }, desc),
                state === 'on' ? h('div', { className: 'auac-risk' }, t('risk')) : null,
              ),
              h('button', {
                type: 'button',
                className: 'auac-switch',
                role: 'switch',
                'aria-checked': checked,
                'aria-label': t('switchLabel'),
                disabled,
                onClick: () => void toggle(),
              }, h('span', { className: 'auac-thumb' })),
            ),
          );
        }

        ctx.slots.inject('settings.general.group.display.item', () => ctx.slots.register({
          name: 'settings.general.group.display.item',
          id: 'auto-uac',
          order: 100,
          label: () => t('title'),
        }, AdminUacRow));
      },
    };
  },
});
