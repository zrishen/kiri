export type DomesticProtocol = 'vless' | 'trojan' | 'shadowsocks';

export interface DomesticFormExtra {
  top: Record<string, unknown>;
  tls: Record<string, unknown>;
  transport: Record<string, unknown>;
}

export interface DomesticFormState {
  protocol: DomesticProtocol;
  server: string;
  serverPort: string;
  credential: string;
  method: string;
  tlsEnabled: boolean;
  serverName: string;
  transportType: string;
  transportPath: string;
  transportHost: string;
  transportServiceName: string;
  extra: DomesticFormExtra;
}

export type DomesticFormField = 'server' | 'serverPort' | 'credential' | 'method' | 'transportPath';
export type DomesticFormErrors = Partial<Record<DomesticFormField, string>>;

export const DOMESTIC_PROTOCOLS: Array<{ value: DomesticProtocol; label: string }> = [
  { value: 'vless', label: 'VLESS' },
  { value: 'trojan', label: 'Trojan' },
  { value: 'shadowsocks', label: 'Shadowsocks' },
];

export const SHADOWSOCKS_METHODS = [
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
  '2022-blake3-chacha20-poly1305',
  'aes-128-gcm',
  'aes-256-gcm',
  'chacha20-ietf-poly1305',
];

export const VLESS_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function isBlankDomesticForm(form: DomesticFormState): boolean {
  return (
    !form.server.trim() &&
    !form.serverPort.trim() &&
    !form.credential.trim() &&
    Object.keys(form.extra.top).length === 0
  );
}

export function emptyDomesticForm(): DomesticFormState {
  return {
    protocol: 'vless',
    server: '',
    serverPort: '',
    credential: '',
    method: 'aes-256-gcm',
    tlsEnabled: false,
    serverName: '',
    transportType: 'tcp',
    transportPath: '',
    transportHost: '',
    transportServiceName: '',
    extra: { top: {}, tls: {}, transport: {} },
  };
}

export function parseDomesticForm(
  outbound: Record<string, unknown>,
): { ok: true; form: DomesticFormState } | { ok: false; error: string } {
  if (!outbound || Object.keys(outbound).length === 0) {
    return { ok: true, form: emptyDomesticForm() };
  }

  const rawType = String(outbound.type ?? '').trim().toLowerCase();
  if (rawType !== 'vless' && rawType !== 'trojan' && rawType !== 'shadowsocks') {
    return {
      ok: false,
      error: `协议「${rawType || '未填写'}」暂不支持表单编辑，请切换到 JSON 模式。`,
    };
  }
  const protocol = rawType;

  const top = { ...outbound };
  delete top.type;
  delete top.server;
  delete top.server_port;
  delete top.tls;
  delete top.transport;

  let credential = '';
  if (protocol === 'vless') {
    credential = String(outbound.uuid ?? '');
    delete top.uuid;
  } else {
    credential = String(outbound.password ?? '');
    delete top.password;
  }

  let method = 'aes-256-gcm';
  if (protocol === 'shadowsocks') {
    method = String(outbound.method ?? 'aes-256-gcm');
    delete top.method;
  }

  const tls = asRecord(outbound.tls);
  const tlsExtra = { ...tls };
  delete tlsExtra.enabled;
  delete tlsExtra.server_name;

  const transport = asRecord(outbound.transport);
  const transportExtra = { ...transport };
  delete transportExtra.type;
  delete transportExtra.path;
  delete transportExtra.service_name;
  const headers = asRecord(transport.headers);
  const headerExtra = { ...headers };
  delete headerExtra.Host;
  delete headerExtra.host;
  if (Object.keys(headerExtra).length > 0) {
    transportExtra.headers = headerExtra;
  } else {
    delete transportExtra.headers;
  }

  const serverPort = outbound.server_port;

  return {
    ok: true,
    form: {
      protocol,
      server: String(outbound.server ?? ''),
      serverPort: serverPort === undefined || serverPort === null ? '' : String(serverPort),
      credential,
      method,
      tlsEnabled: tls.enabled === true || (tls.enabled === undefined && Boolean(tls.server_name)),
      serverName: String(tls.server_name ?? ''),
      transportType: String(transport.type ?? 'tcp').toLowerCase(),
      transportPath: String(transport.path ?? ''),
      transportHost: String(headers.Host ?? headers.host ?? ''),
      transportServiceName: String(transport.service_name ?? ''),
      extra: { top, tls: tlsExtra, transport: transportExtra },
    },
  };
}

export function validateDomesticForm(form: DomesticFormState): DomesticFormErrors {
  const errors: DomesticFormErrors = {};
  const server = form.server.trim();
  if (!server) {
    errors.server = '请填写服务器地址。';
  } else if (/\s/.test(server) || server.includes('://')) {
    errors.server = '服务器地址不能包含空格或协议前缀。';
  }

  const portText = form.serverPort.trim();
  if (!portText) {
    errors.serverPort = '请填写端口。';
  } else if (!/^\d+$/.test(portText)) {
    errors.serverPort = '端口必须是数字。';
  } else {
    const port = Number(portText);
    if (port < 1 || port > 65535) {
      errors.serverPort = '端口范围为 1-65535。';
    }
  }

  const credential = form.credential.trim();
  if (!credential) {
    errors.credential = form.protocol === 'vless' ? '请填写 UUID。' : '请填写密码。';
  } else if (form.protocol === 'vless' && !VLESS_UUID_PATTERN.test(credential)) {
    errors.credential = 'UUID 格式应为 8-4-4-4-12。';
  }

  if (form.protocol === 'shadowsocks' && !form.method.trim()) {
    errors.method = '请选择加密方式。';
  }

  const path = form.transportPath.trim();
  if ((form.transportType === 'ws' || form.transportType === 'http') && path && !path.startsWith('/')) {
    errors.transportPath = '路径需以 / 开头。';
  }

  return errors;
}

export function buildDomesticOutbound(form: DomesticFormState): {
  value: Record<string, unknown>;
  errors: DomesticFormErrors;
} {
  // 空表单表示“未配置”，应允许保存为空对象以清除现有配置。
  if (isBlankDomesticForm(form)) {
    return { value: {}, errors: {} };
  }
  const errors = validateDomesticForm(form);
  const value: Record<string, unknown> = {
    ...form.extra.top,
    type: form.protocol,
    server: form.server.trim(),
  };

  const portText = form.serverPort.trim();
  value.server_port = /^\d+$/.test(portText) ? Number(portText) : portText;

  if (form.protocol === 'vless') {
    value.uuid = form.credential.trim();
  } else {
    value.password = form.credential.trim();
  }
  if (form.protocol === 'shadowsocks') {
    value.method = form.method.trim();
  }

  if (form.protocol !== 'shadowsocks') {
    if (form.tlsEnabled) {
      const serverName = form.serverName.trim();
      value.tls = {
        ...form.extra.tls,
        enabled: true,
        ...(serverName ? { server_name: serverName } : {}),
      };
    }

    if (form.transportType && form.transportType !== 'tcp') {
      const transport: Record<string, unknown> = {
        ...form.extra.transport,
        type: form.transportType,
      };
      if (form.transportType === 'ws' || form.transportType === 'http') {
        delete transport.service_name;
        const path = form.transportPath.trim();
        if (path) transport.path = path;
        else delete transport.path;
        const host = form.transportHost.trim();
        if (host) {
          transport.headers = { ...asRecord(transport.headers), Host: host };
        }
      } else if (form.transportType === 'grpc') {
        delete transport.path;
        delete transport.headers;
        const serviceName = form.transportServiceName.trim();
        if (serviceName) transport.service_name = serviceName;
        else delete transport.service_name;
      }
      value.transport = transport;
    } else if (form.transportType === 'tcp' && Object.keys(form.extra.transport).length > 0) {
      value.transport = { ...form.extra.transport, type: 'tcp' };
    }
  }

  return { value, errors };
}
