import { describe, expect, it } from 'vitest';

import {
  getConnectionStatusLabel,
  inferRunEndStatus,
  PI_HAPPY_CONNECTED_STATUS,
  PI_HAPPY_CONNECTING_STATUS,
  PI_HAPPY_DISCONNECTED_STATUS,
  PI_HAPPY_OFFLINE_STATUS,
} from '../index';
import { ConnectionState } from '../types';

describe('pi-happy index helpers', () => {
  it('exposes stable connection status labels', () => {
    expect(getConnectionStatusLabel(ConnectionState.Disconnected)).toBe(PI_HAPPY_DISCONNECTED_STATUS);
    expect(getConnectionStatusLabel(ConnectionState.Connecting)).toBe(PI_HAPPY_CONNECTING_STATUS);
    expect(getConnectionStatusLabel(ConnectionState.Connected)).toBe(PI_HAPPY_CONNECTED_STATUS);
    expect(getConnectionStatusLabel(ConnectionState.Offline)).toBe(PI_HAPPY_OFFLINE_STATUS);
  });

  it('marks aborted runs as cancelled', () => {
    expect(inferRunEndStatus({
      messages: [{ role: 'assistant', stopReason: 'aborted', content: [] }],
    })).toBe('cancelled');
  });

  it('defaults other runs to completed', () => {
    expect(inferRunEndStatus({
      messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] }],
    })).toBe('completed');
  });
});
