/**
 * dsh-auto-uac Client half.
 *
 * One surface over the Host routes (/admin-uac/*): the elevation toggle in
 * the composer tool row (conversation.input.left), beside the sandbox
 * permission picker. The on-state tooltip carries the risk notice.
 * Own markup and styles; host theme tokens only.
 */
window.__ModuleLoader__.load({
  id: 'dsh-auto-uac',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const EN = {
      switchLabel: 'Admin elevation',
      composerLabel: 'Admin',
      composerStarting: 'UAC…',
      composerTitleOff: 'Admin elevation off — click to enable (one UAC prompt)',
      composerTitleOn: 'Admin elevation on — admin_pwsh runs as administrator without UAC. While on, any process of this Windows user can reach the broker; click to turn off.',
      composerTitleStarting: 'Waiting for the UAC confirmation — click to cancel',
      composerTitleError: 'Admin elevation failed — click to retry (one UAC)',
    };
    const ZH = {
      switchLabel: '管理员提权',
      composerLabel: '管理员',
      composerStarting: '等待UAC…',
      composerTitleOff: '管理员提权已关闭——点击开启（一次 UAC 确认）',
      composerTitleOn: '管理员提权已开启——admin_pwsh 免 UAC 以管理员执行；开启期间本 Windows 用户任何进程都可访问 broker，点击关闭。',
      composerTitleStarting: '等待 UAC 确认——点击取消',
      composerTitleError: '管理员提权失败——点击重试（一次 UAC）',
    };

    const CSS = `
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

        /** State + toggle logic for the composer toggle. */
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

          return { state, checked, disabled, toggle };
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

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'auto-uac',
          order: 10,
          label: () => t('switchLabel'),
        }, AdminUacToggle));
      },
    };
  },
});
