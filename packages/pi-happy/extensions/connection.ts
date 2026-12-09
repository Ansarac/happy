import { loadConfig, loadTicketConfig } from './config';
import { loadCredentials, type PiHappyCredentials } from './credentials';
import { exchangeSessionTicket, type SessionTicketState } from './session-ticket';
import { loadSettings, type PiHappySettings } from './settings';
import type { PiHappyConfig } from './types';

export type PiHappyConnectionInputs = {
  config: PiHappyConfig;
  /** Null when the user is not logged in (file mode only). */
  credentials: PiHappyCredentials | null;
  settings: PiHappySettings;
};

/**
 * Where a session's configuration, credentials and settings come from.
 *
 * Ticket mode (a daemon-started, sandboxed pi): the daemon's answer to the
 * ticket, and no file under the happy home directory is read. It throws
 * SessionTicketError when the exchange fails; there is no fallback to files.
 * Otherwise the happy home directory's files, as for a terminal `pi --happy`.
 */
export async function loadConnectionInputs(ticket: SessionTicketState | null): Promise<PiHappyConnectionInputs> {
  if (ticket) {
    const connection = await exchangeSessionTicket(ticket);
    return {
      config: loadTicketConfig(connection),
      credentials: connection.credentials,
      settings: { machineId: connection.machineId },
    };
  }

  const config = loadConfig();
  const [credentials, settings] = await Promise.all([
    loadCredentials(config.happyHomeDir),
    loadSettings(config.settingsFile),
  ]);
  return { config, credentials, settings };
}
