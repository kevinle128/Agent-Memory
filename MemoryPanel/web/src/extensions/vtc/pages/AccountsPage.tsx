import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, H3, Justify, Modal, Table, Tag, Text } from 'tea-component';
import { useTranslation } from 'react-i18next';
import { tea } from '@/lib/tea-bridge';
import { devicesApi } from '../api';
import { reportError } from '../components/report-error';
import { accountStatus, formatEpochSaigon, type AccountStatus, type DeviceAccount, type DeviceInfo } from '../logic';

const { autotip } = Table.addons;

const STATUS_THEME: Record<AccountStatus, 'success' | 'warning' | 'error' | undefined> = {
  ok: 'success',
  disabled: undefined,
  exhausted: 'warning',
  refresh_failed: 'warning',
  needs_login: 'error',
};

/**
 * The signed-in owner's stored subscription logins and machines. The server sends state only, so no
 * token or login blob can appear on this page.
 */
export default function AccountsPage() {
  const { t } = useTranslation('ext-vtc');
  const [accounts, setAccounts] = useState<DeviceAccount[]>([]);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  // null while the status is unknown; false shows the "feature off" notice instead of the tables.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<DeviceInfo | null>(null);

  // Only the newest reload may write state, so a slow older answer cannot replace a newer list.
  const reloadSeq = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++reloadSeq.current;
    setLoading(true);
    setFailed(false);
    try {
      const on = await devicesApi.status();
      if (seq !== reloadSeq.current) return;
      setEnabled(on);
      if (!on) {
        setAccounts([]);
        setDevices([]);
        return;
      }
      const result = await devicesApi.overview();
      if (seq === reloadSeq.current) {
        setAccounts(result.accounts);
        setDevices(result.devices);
      }
    } catch (err) {
      if (seq !== reloadSeq.current) return;
      setFailed(true);
      tea.notify.error(err);
    } finally {
      if (seq === reloadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const now = Date.now();
  const nameOf = (account: string): string => {
    const a = accounts.find((x) => x.account === account);
    return a ? a.label || a.email : account;
  };

  async function toggle(account: DeviceAccount) {
    setBusy(account.account);
    try {
      await devicesApi.setEnabled(account.account, !account.enabled);
      tea.notify.success(t(account.enabled ? 'accounts.disable.done' : 'accounts.enable.done'));
    } catch (err) {
      reportError(t, err);
    } finally {
      setBusy(null);
      await reload();
    }
  }

  async function revoke(device: DeviceInfo) {
    setBusy(device.device_id);
    try {
      await devicesApi.revoke(device.device_id);
      tea.notify.success(t('devices.revoke.done'));
      setRevoking(null);
    } catch (err) {
      reportError(t, err);
    } finally {
      setBusy(null);
      await reload();
    }
  }

  const statusCell = (a: DeviceAccount) => {
    const status = accountStatus(a, now);
    return (
      <div>
        <Tag theme={STATUS_THEME[status]}>
          {t(`accounts.status.${status}`, { time: formatEpochSaigon(a.exhausted_until) })}
        </Tag>
        {status === 'needs_login' && (
          <Text theme="danger" parent="div">
            {t('accounts.needsLogin')}
          </Text>
        )}
        {a.disabled_reason && status === 'disabled' && (
          <Text theme="weak" parent="div">
            {a.disabled_reason}
          </Text>
        )}
      </div>
    );
  };

  const accountColumns = [
    {
      key: 'account',
      header: t('accounts.col.account'),
      render: (a: DeviceAccount) => (
        <div>
          <div>{a.label || a.email}</div>
          {a.label && (
            <Text theme="weak" parent="div">
              {a.email}
            </Text>
          )}
        </div>
      ),
    },
    { key: 'provider', header: t('accounts.col.tool'), width: 90, render: (a: DeviceAccount) => <Tag>{a.provider}</Tag> },
    { key: 'version', header: t('accounts.col.version'), width: 80, render: (a: DeviceAccount) => a.version },
    { key: 'expires', header: t('accounts.col.expires'), width: 160, render: (a: DeviceAccount) => formatEpochSaigon(a.access_expires_at) },
    { key: 'status', header: t('accounts.col.status'), width: 230, render: statusCell },
    {
      key: 'devices',
      header: t('accounts.col.devices'),
      render: (a: DeviceAccount) =>
        a.devices.length === 0 ? (
          <Text theme="weak">{t('accounts.devicesNone')}</Text>
        ) : (
          a.devices.map((d) => (
            <div key={`${d.device_id}-${d.tool}`}>{devices.find((x) => x.device_id === d.device_id)?.name || d.device_id}</div>
          ))
        ),
    },
    {
      key: 'actions',
      header: t('accounts.col.actions'),
      width: 110,
      render: (a: DeviceAccount) => (
        <Button type="link" disabled={busy === a.account} onClick={() => void toggle(a)}>
          {t(a.enabled ? 'accounts.disable' : 'accounts.enable')}
        </Button>
      ),
    },
  ];

  const deviceColumns = [
    { key: 'name', header: t('devices.col.name'), render: (d: DeviceInfo) => d.name || d.device_id },
    { key: 'state', header: t('devices.col.state'), width: 110, render: (d: DeviceInfo) => <Tag theme={d.online ? 'success' : undefined}>{t(d.online ? 'devices.online' : 'devices.offline')}</Tag> },
    { key: 'lastSeen', header: t('devices.col.lastSeen'), width: 160, render: (d: DeviceInfo) => formatEpochSaigon(d.last_seen_at) },
    {
      key: 'accounts',
      header: t('devices.col.accounts'),
      render: (d: DeviceInfo) => {
        const tools = Object.entries(d.accounts);
        if (tools.length === 0) return <Text theme="weak">{t('devices.noAccount')}</Text>;
        return tools.map(([tool, account]) => (
          <div key={tool}>
            <Tag>{tool}</Tag> {nameOf(account)}
          </div>
        ));
      },
    },
    {
      key: 'actions',
      header: t('devices.col.actions'),
      width: 100,
      render: (d: DeviceInfo) => (
        <Button type="link" disabled={busy === d.device_id} onClick={() => setRevoking(d)}>
          {t('devices.revoke')}
        </Button>
      ),
    },
  ];

  const needLogin = accounts.filter((a) => accountStatus(a, now) === 'needs_login');

  return (
    <div style={{ padding: 20 }}>
      <Justify left={<H3>{t('accounts.title')}</H3>} />
      <Text theme="weak" parent="p">
        {t('accounts.lead')}
      </Text>
      {enabled === false && (
        <Alert type="warning" style={{ marginBottom: 12 }}>
          {t('accounts.featureOff')}
        </Alert>
      )}
      {failed && (
        <Alert type="error" style={{ marginBottom: 12 }}>
          {t('accounts.loadFailed')}
        </Alert>
      )}
      {needLogin.length > 0 && (
        <Alert type="warning" style={{ marginBottom: 12 }}>
          {needLogin.map((a) => `${a.label || a.email}: ${t('accounts.needsLogin')}`).join(' · ')}
        </Alert>
      )}
      {enabled !== false && (
      <>
      <Card>
        <Card.Body title={t('accounts.section')}>
          <Table
            records={accounts}
            recordKey="account"
            columns={accountColumns}
            addons={[autotip({ isLoading: loading, isError: failed, emptyText: t('accounts.empty') })]}
          />
        </Card.Body>
      </Card>
      <Card style={{ marginTop: 16 }}>
        <Card.Body title={t('devices.section')}>
          <Table
            records={devices}
            recordKey="device_id"
            columns={deviceColumns}
            addons={[autotip({ isLoading: loading, isError: failed, emptyText: t('devices.empty') })]}
          />
        </Card.Body>
      </Card>
      </>
      )}
      {revoking && (
        <Modal visible caption={t('devices.revoke.title')} size="m" onClose={() => (busy ? undefined : setRevoking(null))}>
          <Modal.Body>
            <Text parent="p">{revoking.name || revoking.device_id}</Text>
            <Text theme="weak" parent="p">
              {t('devices.revoke.body')}
            </Text>
          </Modal.Body>
          <Modal.Footer>
            <Button type="error" loading={busy === revoking.device_id} onClick={() => void revoke(revoking)}>
              {t('devices.revoke.confirm')}
            </Button>
            <Button type="weak" disabled={busy !== null} onClick={() => setRevoking(null)}>
              {t('devices.cancel')}
            </Button>
          </Modal.Footer>
        </Modal>
      )}
    </div>
  );
}
