import NetInfo, { NetInfoStateType } from "@react-native-community/netinfo";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

// iOS only shares the Wi-Fi name and BSSID when asked (and with location permission).
NetInfo.configure({ shouldFetchWiFiSSID: true });

/** The BSSID (access point MAC) of the connected Wi-Fi, or undefined when not on Wi-Fi. */
export async function currentWifiBssid(): Promise<string | undefined> {
  const state = await NetInfo.fetch();
  if (state.type !== NetInfoStateType.wifi) return undefined;
  const bssid = state.details?.bssid?.toLowerCase();
  // Android returns this placeholder when it will not share the BSSID.
  if (!bssid || bssid === "02:00:00:00:00:00") return undefined;
  return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(bssid) ? bssid : undefined;
}

/** Shrink a camera photo to a small JPEG (about 30–60 KB) for upload. */
export async function compressSelfie(uri: string): Promise<string> {
  const image = await ImageManipulator.manipulate(uri).resize({ width: 480 }).renderAsync();
  const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.6, base64: true });
  if (!saved.base64) throw new Error("Could not prepare the selfie");
  return saved.base64;
}
