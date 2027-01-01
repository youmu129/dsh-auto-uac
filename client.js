/**
 * dsh-auto-uac Client half.
 *
 * Two surfaces over the same Host routes (/admin-uac/*), both per session:
 * - the elevation toggle in the composer tool row (conversation.input.left),
 *   beside the sandbox permission picker; default off for every session;
 * - a composer takeover for admin_pwsh approval requests, offering
 *   "allow once" / "enable for this session" / "reject" through the same
 *   approval seam (pending interaction + composer chain) as ordinary
 *   command review.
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
      composerTitleOff: 'Admin elevation off for this session — click to enable (one UAC prompt)',
      composerTitleOn: 'Admin elevation on for this session — admin_pwsh runs as administrator without UAC. While on, any process of this Windows user can reach the broker; click to turn off.',
      composerTitleStarting: 'Waiting for the UAC confirmation — click to cancel',
      composerTitleError: 'Admin elevation failed — click to retry (one UAC)',
      approvalTitle: 'Admin elevation request (admin_pwsh)',
      approvalDesc: 'This command would run as administrator. Choose how to grant elevation:',
      once: 'Allow once',
      sessionOn: 'Enable for this session',
      reject: 'Reject',
      risk: 'While elevation is on, any process of this Windows user can reach the elevation broker. Turn it off when finished.',
      enableFailed: 'Could not enable the session switch; use Allow once or retry.',
    };
    const ZH = {
      switchLabel: '管理员提权',
      composerLabel: '管理员',
      composerStarting: '等待UAC…',
      composerTitleOff: '本会话管理员提权已关闭——点击开启（一次 UAC 确认）',
      composerTitleOn: '本会话管理员提权已开启——admin_pwsh 免 UAC 以管理员执行；开启期间本 Windows 用户任何进程都可访问 broker，点击关闭。',
      composerTitleStarting: '等待 UAC 确认——点击取消',
      composerTitleError: '管理员提权失败——点击重试（一次 UAC）',
      approvalTitle: '管理员提权请求（admin_pwsh）',
      approvalDesc: '该命令将以管理员身份执行。选择授权方式：',
      once: '提权一次',
      sessionOn: '本会话开启',
      reject: '拒绝',
      risk: '提权开启期间，本 Windows 用户的任何进程都可访问提权 broker；用完请关闭。',
      enableFailed: '未能开启本会话开关；可改用「提权一次」或重试。',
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
.auac-approval { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg, 12px); background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)); }
.auac-approval-title { font-size: 13px; font-weight: 600; line-height: 20px; color: var(--dsw-alias-label-primary); }
.auac-approval-reason { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; word-break: break-all; max-height: 132px; overflow: auto; }
.auac-approval-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.auac-approval-risk { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-warn-primary); }
.auac-approval-error { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.auac-approval-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.auac-btn { height: 28px; padding: 0 12px; border-radius: var(--dsw-radius-md, 8px); border: 1px solid var(--dsw-alias-border-l2); background: transparent; font: inherit; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); cursor: pointer; }
@media (hover: hover) { .auac-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); } }
.auac-btn:disabled { cursor: default; opacity: 0.6; }
.auac-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.auac-btn-once { background: var(--dsw-alias-brand-primary); border-color: transparent; color: var(--dsw-alias-bg-base); }
.auac-btn-session { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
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

        /** Per-session switch state + toggle logic for the composer toggle. */
        function useAdminUac(sessionId) {
          // Bind the service methods: passing them unbound loses `this` when
          // React invokes them, which crashes the slot entry (abdication).
          React.useSyncExternalStore(
            callback => ctx.locale.subscribe(callback),
            () => ctx.locale.getSnapshot(),
          );
          const [view, setView] = React.useState(null);
          const [busy, setBusy] = React.useState(false);

          const refresh = React.useCallback(async () => {
            if (sessionId === undefined) return;
            try {
              const res = await fetch(`/admin-uac/state?session=${encodeURIComponent(sessionId)}`, { credentials: 'same-origin' });
              if (res.ok) setView(await res.json());
            } catch { /* host unreachable; keep last view */ }
          }, [sessionId]);

          React.useEffect(() => {
            void refresh();
            const timer = setInterval(() => void refresh(), 2000);
            return () => clearInterval(timer);
          }, [refresh]);

          const enabled = view?.enabled === true;
          const brokerState = view?.state ?? 'off';
          const state = !enabled ? 'off'
            : brokerState === 'on' ? 'on'
            : brokerState === 'starting' ? 'starting'
            : brokerState === 'error' ? 'error'
            : 'off';
          const checked = enabled;
          // While starting, the control stays operable so the user can cancel
          // a pending UAC wait from the UI (the host aborts the readiness poll).
          const disabled = busy || view === null || sessionId === undefined;

          const toggle = React.useCallback(async () => {
            if (disabled) return;
            setBusy(true);
            try {
              const res = await fetch(enabled ? '/admin-uac/disable' : '/admin-uac/enable', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ session: sessionId }),
              });
              if (res.ok) setView(await res.json());
            } catch { /* surfaced by the next poll */ }
            setBusy(false);
            void refresh();
          }, [enabled, disabled, refresh, sessionId]);

          return { state, checked, disabled, toggle };
        }

        /** Primary surface: compact per-session toggle in the composer tool row. */
        function AdminUacToggle(props) {
          const { state, checked, disabled, toggle } = useAdminUac(props.sessionId);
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

        /**
         * Approval takeover for admin_pwsh: same pending-interaction seam as
         * ordinary command review, with three explicit choices. "Enable for
         * this session" flips the session switch (one UAC if the broker is not
         * live) before granting the pending call.
         */
        function AdminUacApproval(props) {
          const matched = props.matched;
          const sessionId = props.sessionId ?? matched.sessionId;
          const [busy, setBusy] = React.useState(false);
          const [err, setErr] = React.useState(null);

          const answer = React.useCallback(async outcome => {
            if (busy || !matched.answerable) return;
            setBusy(true);
            try { await matched.answer(outcome); } catch { setBusy(false); }
          }, [busy, matched]);

          const allowSession = React.useCallback(async () => {
            if (busy || !matched.answerable || sessionId === undefined) return;
            setBusy(true);
            setErr(null);
            try {
              const res = await fetch('/admin-uac/enable', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ session: sessionId }),
              });
              if (!res.ok) throw new Error(`enable failed: ${res.status}`);
              await matched.answer('allowed-once');
            } catch {
              setErr(t('enableFailed'));
              setBusy(false);
            }
          }, [busy, matched, sessionId, t]);

          const keydown = event => {
            if (event.key !== 'Enter' && event.key !== 'Escape') return;
            if (event.target.closest('button')) return;
            event.preventDefault();
            if (event.key === 'Enter') void answer('allowed-once');
            else void answer('rejected');
          };

          const title = matched.displayReason !== undefined
            ? ctx.locale.resolveText(matched.displayReason)
            : (matched.reason ?? t('approvalTitle'));
          const detail = matched.callId !== undefined && typeof props.renderSlot === 'function'
            ? props.renderSlot('conversation.approval.detail', { callId: matched.callId })
            : null;

          return h('div', { className: 'auac-approval', onKeyDown: keydown },
            h('style', null, CSS),
            h('div', { className: 'auac-approval-title' }, t('approvalTitle')),
            h('div', { className: 'auac-approval-reason' }, title),
            detail,
            h('div', { className: 'auac-approval-desc' }, t('approvalDesc')),
            h('div', { className: 'auac-approval-risk' }, t('risk')),
            err !== null ? h('div', { className: 'auac-approval-error', role: 'alert' }, err) : null,
            h('div', { className: 'auac-approval-actions' },
              h('button', { type: 'button', className: 'auac-btn auac-btn-reject', disabled: busy, onClick: () => void answer('rejected') }, t('reject')),
              h('button', { type: 'button', className: 'auac-btn auac-btn-session', disabled: busy, onClick: () => void allowSession() }, t('sessionOn')),
              h('button', { type: 'button', className: 'auac-btn auac-btn-once', disabled: busy, onClick: () => void answer('allowed-once') }, t('once')),
            ),
          );
        }

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'auto-uac',
          order: 10,
          label: () => t('switchLabel'),
        }, AdminUacToggle));

        // Chain entries are tried in ascending priority; the built-in approval
        // panel sits at 1, so this takeover wins only for admin_pwsh asks and
        // everything else falls through to ordinary review.
        ctx.slots.inject('conversation.composer', () => ctx.slots.register({
          name: 'conversation.composer',
          priority: 0,
          select: ({ pendingInteraction }) => (
            pendingInteraction != null
            && pendingInteraction.kind === 'approval'
            && pendingInteraction.toolName === 'admin_pwsh'
          ) ? pendingInteraction : null,
        }, AdminUacApproval));
      },
    };
  },
});
