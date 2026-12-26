import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { RemoteReaderSettings } from './RemoteReaderSettings';
import { messages } from '../../i18n';
import { useUIStore } from '../../stores/uiStore';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const remoteReaderMessages = messages.settings.advanced.remoteReader;

describe('RemoteReaderSettings', () => {
  const invokeMock = vi.mocked(invoke);
  let container: HTMLDivElement;
  let root: Root;
  let configResult: () => Promise<unknown>;

  const configCalls = () =>
    invokeMock.mock.calls.filter(([command]) => command === 'set_remote_reader_config');

  const render = async () => {
    await act(async () => {
      root.render(<RemoteReaderSettings />);
    });
  };

  const typePort = async (value: string) => {
    const input = container.querySelector('input[inputmode="numeric"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const click = async (element: Element | null | undefined) => {
    expect(element).toBeTruthy();
    await act(async () => {
      (element as HTMLElement).click();
    });
  };

  const portButton = () =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === remoteReaderMessages.applyPort,
    );

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useUIStore.setState({ theme: 'dark', language: 'ko' });
    configResult = async () => ({
      enabled: true,
      port: 9100,
      running: true,
      url: 'http://100.80.120.50:9100',
      error: null,
    });
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'get_remote_reader_status') {
        return { enabled: false, port: 8791, running: false, url: null, error: null };
      }
      if (command === 'set_remote_reader_config') return configResult();
      return undefined;
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it('never sends a port the backend cannot bind', async () => {
    await render();

    for (const value of ['80', '70000', 'abc', '', '9100.5']) {
      await typePort(value);
      await click(portButton());
    }

    expect(configCalls()).toHaveLength(0);
    expect(container.textContent).toContain(remoteReaderMessages.invalidPort);
  });

  it('enables the reader on the port currently typed, and shows the address to open', async () => {
    await render();
    await typePort('9100');

    await click(container.querySelector('[role="switch"]'));

    expect(configCalls()).toEqual([['set_remote_reader_config', { enabled: true, port: 9100 }]]);
    expect(container.textContent).toContain('http://100.80.120.50:9100');
  });

  it('turns the reader off even while the port field holds unusable text', async () => {
    // Stopping remote access must never be blocked by an unrelated form error.
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'get_remote_reader_status') {
        return { enabled: true, port: 9100, running: true, url: 'http://100.80.120.50:9100', error: null };
      }
      if (command === 'set_remote_reader_config') {
        return { enabled: false, port: 9100, running: false, url: null, error: null };
      }
      return undefined;
    });
    await render();
    await typePort('abc');

    await click(container.querySelector('[role="switch"]'));

    expect(configCalls()).toEqual([['set_remote_reader_config', { enabled: false, port: 9100 }]]);
    expect(container.textContent).toContain(remoteReaderMessages.stopped);
  });

  it('does not show an address while the reader is disabled', async () => {
    // After "Reset all" the settings say disabled; a stale address must not be offered.
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'get_remote_reader_status') {
        return { enabled: false, port: 8791, running: true, url: 'http://100.80.120.50:8791', error: null };
      }
      return undefined;
    });

    await render();

    expect(container.textContent).not.toContain('http://100.80.120.50:8791');
    expect(container.textContent).toContain(remoteReaderMessages.stopped);
  });

  it('shows why the reader did not start instead of looking enabled and silent', async () => {
    configResult = async () => ({
      enabled: true,
      port: 8791,
      running: false,
      url: null,
      error: 'Tailscale 주소를 찾지 못했습니다.',
    });
    await render();

    await click(container.querySelector('[role="switch"]'));

    expect(container.textContent).toContain('Tailscale 주소를 찾지 못했습니다.');
    expect(container.textContent).not.toContain(remoteReaderMessages.addressLabel);
  });

  it('reports a rejected settings change and keeps the previous state', async () => {
    configResult = async () => {
      throw new Error('DB not initialized');
    };
    await render();

    await click(container.querySelector('[role="switch"]'));

    expect(container.textContent).toContain(remoteReaderMessages.applyFailed('Error: DB not initialized'));
    expect(container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  });
});
