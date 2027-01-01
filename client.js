/**
 * dsh-auto-uac Client half.
 *
 * Two surfaces over the same Host routes (/admin-uac/*):
 * - the primary switch: a compact toggle in the composer tool row
 *   (conversation.input.left), beside the sandbox permission picker;
 * - a detail row in General Settings' display group with the risk notice.
 * Own markup and styles; host theme tokens only.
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
      composerLabel: 'Admin',
      composerStarting: 'UAC…',
      composerTitleOff: 'Admin elevation off — click to enable (one UAC prompt)',
      composerTitleOn: 'Admin elevation on — admin_pwsh runs as administrator without UAC. Click to turn off.',
      composerTitleStarting: 'Waiting for the UAC confirmation — click to cancel',
      composerTitleError: 'Admin elevation failed — click to retry (one UAC)',
    };
    const ZH = {
      title: '管理员提权（admin_pwsh）',
      off: '已关闭。开启时弹出一次 UAC 确认；开启期间 admin_pwsh 以管理员权限执行，不再弹窗。',
      starting: '等待 UAC 确认——请在弹窗中点击「是」。',
      on: '已开启。admin_pwsh 就绪，调用直接以管理员权限执行，免 UAC。',
      risk: '开启期间，本 Windows 用户的任何进程都可访问提权 broker；用完请关闭。',
      errorHint: '关闭再打开开关可重试（一次 UAC）。',
      switchLabel: '管理员提权',
      composerLabel: '管理员',
      composerStarting: '等待UAC…',
      composerTitleOff: '管理员提权已关闭——点击开启（一次 UAC 确认）',
      composerTitleOn: '管理员提权已开启——admin_pwsh 免 UAC 以管理员执行；点击关闭',
      composerTitleStarting: '等待 UAC 确认——点击取消',
      composerTitleError: '管理员提权失败——点击重试（一次 UAC）',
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
.auac-toggle { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px; border: none; border-radius: var(--dsw-radius-md, 8px); background: transparent; font: inherit; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: pointer; }
@media (hover: hover) { .auac-toggle:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); } }
.auac-toggle:disabled { cursor: default; opacity: 0.6; }
.auac-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.auac-toggle[data-state='on'] { color: var(--dsw-alias-brand-primary); }
.auac-toggle[data-state='starting'] { color: var(--dsw-alias-state-warn-primary); }
.auac-toggle[data-state='error'] { color: var(--dsw-alias-state-error-primary); }
.auac-toggle svg { flex: none; }
`;

    const SHIELD_PATH = 'M8 1 L14 3.2 V8 C14 11.8 11.6 14.2 8 15 C4.4 14.2 2 11.8 2 8 V3.2 Z';
    function Shield({ filled }) {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true },
        h('path', {
          d: SHIELD_PATH,
          fill: filled ? 'currentColor' : 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinejoin: 'round',
        }));
    }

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

        /** Shared state + toggle logic for both surfaces. */
        function useAdminUac() {
          // Bind the service methods: passing them unbound loses `this` when
          // React invokes them, which crashes the slot entry (abdication).
          React.useSyncExternalStore(
            callback => ctx.locale.subscribe(callback),
            () => ctx.locale.getSnapshot(),
          );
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
          // While starting, the control stays operable so the user can cancel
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

          return { view, state, checked, disabled, toggle, t };
        }

        /** Primary surface: compact toggle in the composer tool row. */
        function AdminUacToggle() {
          const { state, checked, disabled, toggle } = useAdminUac();
          const title = state === 'on' ? t('composerTitleOn')
            : state === 'starting' ? t('composerTitleStarting')
            : state === 'error' ? t('composerTitleError')
            : t('composerTitleOff');
          const label = state === 'starting' ? t('composerStarting') : t('composerLabel');
          return h(React.Fragment, null,
            h('style', null, CSS),
            h('button', {
              type: 'button',
              className: 'auac-toggle',
              'data-state': state,
              'aria-pressed': checked,
              'aria-label': t('switchLabel'),
              title,
              disabled,
              onClick: () => void toggle(),
            }, h(Shield, { filled: checked }), label),
          );
        }

        /** Detail surface: General Settings row with the risk notice. */
        function AdminUacRow() {
          const { view, state, checked, disabled, toggle } = useAdminUac();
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

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'auto-uac',
          order: 10,
          label: () => t('switchLabel'),
        }, AdminUacToggle));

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
