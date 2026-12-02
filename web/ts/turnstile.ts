type TurnstileOptions = {
  sitekey: string;
  appearance: 'interaction-only';
  'response-field': false;
  'refresh-expired': 'manual';
  callback: (token: string) => void;
  'expired-callback': () => void;
  'error-callback': () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileOptions) => string;
  reset: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
    onTurnstileLoad?: () => void;
  }
}

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad';
const pendingMessage = 'Die Bot-Prüfung läuft noch. Bitte warten Sie einen Moment.';
const unavailableMessage = 'Die Bot-Prüfung ist nicht verfügbar. Bitte laden Sie die Seite neu.';

let apiPromise: Promise<TurnstileApi> | undefined;

function loadTurnstile(): Promise<TurnstileApi> {
  apiPromise ??= new Promise((resolve, reject) => {
    if (window.turnstile) return resolve(window.turnstile);
    const timeout = window.setTimeout(reject, 15000);
    const fail = () => {
      window.clearTimeout(timeout);
      reject();
    };
    window.onTurnstileLoad = () => {
      delete window.onTurnstileLoad;
      const api = window.turnstile;
      if (!api) return fail();
      window.clearTimeout(timeout);
      resolve(api);
    };

    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.addEventListener('error', fail, { once: true });
    document.head.appendChild(script);
  });
  return apiPromise;
}

function prepareWidget(widget: HTMLElement): void {
  const form = widget.closest('form');
  const input = form?.querySelector<HTMLInputElement>('input[data-turnstile-token]');
  const status = form?.querySelector<HTMLElement>('[data-turnstile-status]');
  const sitekey = widget.dataset.sitekey;
  if (!form || !input || !status || !sitekey) return;

  const showStatus = (message: string): void => {
    status.textContent = message;
    status.hidden = !message;
  };
  let unavailable = false;
  let reset = () => { input.value = ''; };

  // Auch Absenden per Eingabetaste sowie AJAX-Formulare müssen auf ein Token warten.
  form.addEventListener('submit', (event) => {
    if (!input.value) {
      event.preventDefault();
      event.stopImmediatePropagation();
      showStatus(unavailable ? unavailableMessage : pendingMessage);
      return;
    }
    window.setTimeout(() => reset(), 0);
  }, { capture: true });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) reset();
  });

  const fail = () => {
    unavailable = true;
    input.value = '';
    showStatus(unavailableMessage);
  };
  void loadTurnstile().then((api) => {
    const id = api.render(widget, {
      sitekey,
      appearance: 'interaction-only',
      'response-field': false,
      'refresh-expired': 'manual',
      callback: (token) => {
        input.value = token;
        unavailable = false;
        if (!status.hidden) showStatus('Bot-Prüfung abgeschlossen. Sie können das Formular absenden.');
      },
      'expired-callback': () => reset(),
      'error-callback': fail,
    });
    reset = () => {
      input.value = '';
      showStatus('');
      api.reset(id);
    };
  }).catch(fail);
}

document.querySelectorAll<HTMLElement>('.cf-turnstile').forEach(prepareWidget);

export {};
