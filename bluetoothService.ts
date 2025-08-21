// src/services/bluetoothService.ts
import RNBluetoothClassic, {
  BluetoothDevice,
} from 'react-native-bluetooth-classic';
import { PermissionsAndroid, Platform } from 'react-native';

(global as any).Buffer = require('buffer').Buffer;

const SPP_UUID = '00001101-0000-1000-8000-00805F9B34FB';
const CONNECT_TIMEOUT_MS = 12_000;

let activeConn: BluetoothDevice | null = null;
let onReceiveCallback: ((b64: string) => void) | null = null;

/**
 * set a callback to receive base64 packets from the remote peer
 */
export function setOnReceive(cb: (b64: string) => void) {
  onReceiveCallback = cb;
}

/**
 * send a base64 string over the current RFCOMM connection
 */
export async function sendBase64(b64: string) {
  if (!activeConn || !activeConn.isConnected) return;
  try {
    // write without response (faster)
    await activeConn.write(b64);
  } catch (e) {
    // Some versions use writeWithoutResponse vs write, library differences exist
    try {
      // @ts-ignore
      await activeConn.writeWithoutResponse?.(b64);
    } catch (err) {
      console.warn('sendBase64 error', err);
    }
  }
}

/**
 * Disconnect current connection
 */
export async function disconnect() {
  try {
    if (activeConn && activeConn.isConnected) {
      await activeConn.disconnect();
    }
  } catch (e) {
    // ignore
  } finally {
    activeConn = null;
  }
}

/**
 * Request runtime permissions on Android (Bluetooth + Audio)
 */
async function requestPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;

  // Request all known typed permissions
  const perms = [
    PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
    PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
    PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
  ];

  const res1 = await PermissionsAndroid.requestMultiple(perms);
  const allGranted1 = Object.values(res1).every(v => v === PermissionsAndroid.RESULTS.GRANTED);

  // Request the untyped one separately
  const res2 = await PermissionsAndroid.request('android.permission.MODIFY_AUDIO_SETTINGS' as any);
  const allGranted2 = res2 === PermissionsAndroid.RESULTS.GRANTED;

  return allGranted1 && allGranted2;
}



/**
 * scanAndConnect(onStatus)
 * - Reports progress via onStatus string messages (UI expects this).
 * - Attempts to connect as client to the first bonded device that looks like a phone (avoid devices named esp32/arduino).
 * - If client connect fails, falls back to host mode and waits for incoming RFCOMM connection.
 */
export async function scanAndConnect(onStatus: (msg: string) => void) {
  try {
    if (Platform.OS !== 'android') {
      onStatus('Error: Phone-to-phone Bluetooth intercom only supported on Android.');
      return;
    }

    const ok = await requestPermissions();
    if (!ok) {
      onStatus('Required permissions not granted');
      return;
    }

    onStatus('Listing paired (bonded) devices...');
    const bonded = await RNBluetoothClassic.getBondedDevices();

    if (!bonded || bonded.length === 0) {
      onStatus('No paired devices found. Please pair devices in system Bluetooth settings and retry.');
      return;
    }

    // Pick candidate device (avoid obvious IoT names)
    const candidate: BluetoothDevice = bonded.find(d => {
      const n = (d.name || '').toLowerCase();
      if (!n) return false;
      if (n.includes('esp32') || n.includes('arduino') || n.includes('ble')) return false;
      return true;
    }) || bonded[0];

    onStatus('Found: ' + (candidate.name || candidate.address));

    // Try client connect
    onStatus('Connecting as client...');
    let connection: BluetoothDevice | null = null;
    let timer: any = null;
    try {
        const connectPromise = (async () => {
            const bonded = await RNBluetoothClassic.getBondedDevices();
            const dev = bonded.find(d => d.address === candidate.address);
            if (!dev) throw new Error('Device not found among paired devices');

            return await RNBluetoothClassic.connectToDevice(dev.address, {
            UUID: SPP_UUID,
            delimiter: ''
            });
        })();

        const timeout = new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error('Connect timeout')), CONNECT_TIMEOUT_MS);
    });

    connection = await Promise.race([
        connectPromise,
        timeout
    ]) as BluetoothDevice;

        if (timer) clearTimeout(timer);

        onStatus('Connected');
        activeConn = connection;
        setupConnectionEvents(connection, onStatus);
        onStatus('Intercom session started');
        return;

    } catch (err) {
        if (timer) clearTimeout(timer);
        onStatus('Connection failed: ' + (err as Error).message);
    }
    // Host mode (accept incoming)
    onStatus('Starting host (waiting for incoming connection)...');
    try {
      const serverConn = await RNBluetoothClassic.accept({ UUID: SPP_UUID, delimiter: '' });
      activeConn = serverConn;
      onStatus('Peer connected (host)');
      setupConnectionEvents(serverConn, onStatus);
      onStatus('Intercom session started (host)');
      return;
    } catch (e) {
      onStatus('Host failed: ' + (e && (e as Error).message ? (e as Error).message : String(e)));
      return;
    }
  } catch (e) {
    onStatus('Error: ' + (e && (e as Error).message ? (e as Error).message : String(e)));
  }
}

/**
 * Attach read handler to connection. Many versions of react-native-bluetooth-classic emit 'onDataReceived'.
 * We try to use event API, otherwise poll read().
 */
function setupConnectionEvents(connection: BluetoothDevice, onStatus: (s: string) => void) {
  // Prefer event-based API
  try {
    // @ts-ignore: some lib versions provide onDataReceived
    if (typeof connection.onDataReceived === 'function') {
      // event signature may be (event) where event.data is string
      // @ts-ignore
      const sub = connection.onDataReceived((ev: any) => {
        try {
          const data = ev?.data;
          if (data && typeof data === 'string') {
            if (onReceiveCallback) onReceiveCallback(data);
          }
        } catch (err) {
          // ignore
        }
      });
      // no cleanup here (will be cleaned when disconnect called)
      onStatus('Listening for incoming data (event-based).');
      return;
    }
  } catch (e) {
    // ignore and fallback
  }

  // Polling fallback
  (async function pollingLoop() {
    onStatus('Listening for incoming data (polling).');
    while (connection && connection.isConnected) {
      try {
        // some lib versions expose read() or readFromDevice()
        // @ts-ignore
        const incoming: string | null = await (connection.read?.() ?? connection.readFromDevice?.());
        if (incoming) {
          if (onReceiveCallback) onReceiveCallback(incoming);
        } else {
          await sleep(8);
        }
      } catch (err) {
        await sleep(12);
      }
    }
  })();
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
