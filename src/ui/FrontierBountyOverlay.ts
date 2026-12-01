import { EventBus } from '../engine/Events';

/**
 * Frontier Bounty: Dustport — full-viewport iframe overlay (Spec 41 §3 Phase 4).
 *
 * Mirrors `LunarFrontierOverlay` for the Dustport frontier-town client:
 * opens `http://${hostname}:5175/` in a full-viewport iframe with a chrome
 * silver / amber navigation bar, a [◄ RETURN] button, and an [Esc] hotkey
 * that emits `TRANSITION_TO_LOBBY`. Unlike Lunar Frontier, the Dustport
 * client is fully self-contained (no shard server), so health polling only
 * checks the Vite client itself.
 */
export class FrontierBountyOverlay {
  private container: HTMLElement;
  private iframe: HTMLIFrameElement | null = null;
  private statusBadge: HTMLElement;
  private pollIntervalId: number | null = null;
  private clientUrl: string;
  private eventBus: EventBus;

  constructor(eventBus: EventBus, config?: { clientUrl?: string }) {
    this.eventBus = eventBus;
    this.clientUrl = config?.clientUrl || `http://${window.location.hostname}:5175/`;

    this.container = document.createElement('div');
    this.container.id = 'frontier-bounty-overlay';
    this.container.style.position = 'fixed';
    this.container.style.inset = '0';
    this.container.style.zIndex = '100';
    this.container.style.display = 'flex';
    this.container.style.flexDirection = 'column';

    // Chrome silver / amber top navigation bar
    const navBar = document.createElement('div');
    navBar.style.height = '48px';
    navBar.style.background = 'rgba(15, 23, 42, 0.95)';
    navBar.style.borderBottom = '2px solid #f59e0b';
    navBar.style.display = 'flex';
    navBar.style.alignItems = 'center';
    navBar.style.padding = '0 16px';
    navBar.style.gap = '16px';

    // Return button
    const returnBtn = document.createElement('button');
    returnBtn.textContent = '◄ RETURN TO PLAYGROUND';
    returnBtn.style.background = '#f59e0b';
    returnBtn.style.color = '#1c1917';
    returnBtn.style.border = 'none';
    returnBtn.style.padding = '8px 16px';
    returnBtn.style.borderRadius = '4px';
    returnBtn.style.cursor = 'pointer';
    returnBtn.style.fontWeight = 'bold';

    returnBtn.addEventListener('click', () => {
      this.eventBus.emit('TRANSITION_TO_LOBBY', { reason: 'return_button' });
    });

    // Status badge
    this.statusBadge = document.createElement('span');
    this.statusBadge.style.fontSize = '12px';
    this.statusBadge.style.color = '#a8a29e';
    this.statusBadge.textContent = '⏳ CONNECTING TO DUSTPORT (5175)…';

    navBar.appendChild(returnBtn);
    navBar.appendChild(this.statusBadge);

    // Iframe container
    const iframeContainer = document.createElement('div');
    iframeContainer.style.flex = '1';
    iframeContainer.style.position = 'relative';

    this.iframe = document.createElement('iframe');
    this.iframe.src = this.clientUrl;
    this.iframe.style.width = '100%';
    this.iframe.style.height = '100%';
    this.iframe.style.border = 'none';
    this.iframe.style.background = '#1c1917';

    iframeContainer.appendChild(this.iframe);

    this.container.appendChild(navBar);
    this.container.appendChild(iframeContainer);
    document.body.appendChild(this.container);

    // [Esc] returns to the playground lobby
    this.setupKeyboardListener();

    // Health polling
    this.startHealthPolling();
  }

  private setupKeyboardListener(): void {
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        this.eventBus.emit('TRANSITION_TO_LOBBY', { reason: 'escape_key' });
      }
    };

    window.addEventListener('keydown', handler);

    // Store handler on container for cleanup
    (this.container as { keyboardHandler?: (event: KeyboardEvent) => void }).keyboardHandler = handler;
  }

  private startHealthPolling(): void {
    this.pollIntervalId = window.setInterval(() => {
      void this.checkClientHealth();
    }, 5000);
  }

  /** HEAD-probe the Dustport Vite client (:5175) and mirror status in the badge. */
  public async checkClientHealth(): Promise<{ clientOnline: boolean }> {
    try {
      const clientResponse = await fetch(this.clientUrl, {
        method: 'HEAD',
        cache: 'no-cache',
      });

      if (clientResponse.ok) {
        this.statusBadge.textContent = '🟢 DUSTPORT CLIENT ONLINE (5175)';
        return { clientOnline: true };
      }
    } catch {
      // Client not reachable
    }
    this.statusBadge.textContent = '🔴 CLIENT OFFLINE — run: npm run mando:client';
    return { clientOnline: false };
  }

  public destroy(): void {
    if (this.pollIntervalId !== null) {
      clearInterval(this.pollIntervalId);
      this.pollIntervalId = null;
    }

    // Remove keyboard listener
    const handler = (
      this.container as { keyboardHandler?: (event: KeyboardEvent) => void }
    ).keyboardHandler;
    if (handler) {
      window.removeEventListener('keydown', handler);
    }

    // Remove iframe and container
    if (this.iframe) {
      this.iframe.src = 'about:blank';
      this.iframe.remove();
      this.iframe = null;
    }

    if (this.container && this.container.parentNode) {
      this.container.parentNode.removeChild(this.container);
    }
  }
}
