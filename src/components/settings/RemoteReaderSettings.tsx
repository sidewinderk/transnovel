import { useEffect, useId, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '../common/Button';
import { Input } from '../common/Input';
import { Toggle } from '../common/Toggle';
import { useUIStore } from '../../stores/uiStore';
import { useSettingsMessages } from './useSettingsMessages';

interface RemoteReaderStatus {
  enabled: boolean;
  port: number;
  running: boolean;
  url: string | null;
  error: string | null;
}

const DEFAULT_PORT = 8791;
const MIN_PORT = 1024;
const MAX_PORT = 65535;

const parsePort = (value: string): number | null => {
  if (!/^\d+$/.test(value.trim())) {
    return null;
  }
  const port = Number(value.trim());
  return port >= MIN_PORT && port <= MAX_PORT ? port : null;
};

export const RemoteReaderSettings: React.FC = () => {
  const [status, setStatus] = useState<RemoteReaderStatus | null>(null);
  const [portText, setPortText] = useState(String(DEFAULT_PORT));
  const [isApplying, setIsApplying] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const portId = useId();
  const isDark = useUIStore((state) => state.theme) === 'dark';
  const remoteReaderMessages = useSettingsMessages().advanced.remoteReader;

  useEffect(() => {
    let cancelled = false;
    const loadStatus = async () => {
      try {
        const loaded = await invoke<RemoteReaderStatus | undefined>('get_remote_reader_status');
        if (cancelled || !loaded) return;
        setStatus(loaded);
        setPortText(String(loaded.port));
      } catch (error) {
        console.error('Failed to load remote reader status:', error);
      }
    };
    void loadStatus();
    return () => {
      cancelled = true;
    };
  }, []);

  const apply = async (enabled: boolean, keepSavedPortIfInvalid = false) => {
    // Turning the reader off must work even while the port field holds unusable text.
    const port = parsePort(portText)
      ?? (keepSavedPortIfInvalid ? status?.port ?? DEFAULT_PORT : null);
    if (port === null) {
      setFormError(remoteReaderMessages.invalidPort);
      return;
    }

    setFormError(null);
    setIsApplying(true);
    try {
      setStatus(await invoke<RemoteReaderStatus>('set_remote_reader_config', { enabled, port }));
    } catch (error) {
      setFormError(remoteReaderMessages.applyFailed(String(error)));
    } finally {
      setIsApplying(false);
    }
  };

  const enabled = status?.enabled ?? false;
  const mutedText = isDark ? 'text-slate-400' : 'text-slate-500';

  return (
    <div className={`border-t pt-6 ${isDark ? 'border-slate-700' : 'border-slate-200'}`}>
      <h3 className={`text-lg font-medium mb-2 ${isDark ? 'text-white' : 'text-slate-900'}`}>
        {remoteReaderMessages.title}
      </h3>
      <p className={`text-sm mb-4 ${mutedText}`}>{remoteReaderMessages.description}</p>
      <div className="space-y-3">
        <Toggle
          label={remoteReaderMessages.enableLabel}
          checked={enabled}
          onChange={(checked) => void apply(checked, !checked)}
          disabled={isApplying}
        />
        <div className="flex items-end gap-3">
          <Input
            id={portId}
            label={remoteReaderMessages.portLabel}
            className="w-28"
            inputMode="numeric"
            value={portText}
            onChange={(event) => setPortText(event.target.value)}
            disabled={isApplying}
          />
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void apply(enabled)}
            isLoading={isApplying}
            disabled={isApplying}
          >
            {remoteReaderMessages.applyPort}
          </Button>
        </div>
        <div role="status" aria-live="polite" className="text-sm">
          {formError ? (
            <p className="text-red-500">{formError}</p>
          ) : enabled && status?.running && status.url ? (
            <p className={isDark ? 'text-slate-300' : 'text-slate-600'}>
              {remoteReaderMessages.addressLabel}{' '}
              <span className={`font-mono select-all ${isDark ? 'text-white' : 'text-slate-900'}`}>
                {status.url}
              </span>
            </p>
          ) : enabled ? (
            <p className="text-red-500">{status?.error ?? remoteReaderMessages.notRunning}</p>
          ) : (
            <p className={mutedText}>{remoteReaderMessages.stopped}</p>
          )}
        </div>
      </div>
    </div>
  );
};
