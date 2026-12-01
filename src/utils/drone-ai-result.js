import { normalizeWarnEvent } from "@/utils/plan-algorithm-data.js";

/** @param {Record<string, any> | null | undefined} drone */
export function resolveDroneSn(drone) {
  return String(drone?.sn ?? drone?.mqttSn ?? "").trim();
}

/** @param {Record<string, any> | null | undefined} drone */
export function resolveDroneThirdPartyId(drone) {
  return String(
    drone?.thirdPartyId ??
      drone?.third_party_id ??
      drone?.uuid ??
      drone?.taskUuid ??
      drone?.task_uuid ??
      "",
  ).trim();
}

/**
 * @param {Record<string, any> | null | undefined} detail
 */
export function formatAiAlertCoord(detail) {
  if (!detail || typeof detail !== "object") return "—";
  const lng = detail.longitude ?? detail.lng;
  const lat = detail.latitude ?? detail.lat;
  if (
    lng != null &&
    lat != null &&
    Number.isFinite(Number(lng)) &&
    Number.isFinite(Number(lat))
  ) {
    return `${Number(lng)}, ${Number(lat)}`;
  }
  return String(detail.coord ?? "—").trim() || "—";
}

/** @param {string} sn 无人机 SN */
export function buildDroneAiResultYxTopic(sn) {
  return `drone/${String(sn || "").trim()}/aiResult-yx`;
}

/** @param {Record<string, any> | null | undefined} drone */
export function isYxDrone(drone) {
  const name = String(drone?.name ?? "").trim();
  return /yx/i.test(name);
}

function parseMqttPayload(msg) {
  if (msg == null) return null;

  let raw = msg;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }

  if (typeof raw !== "object" || raw === null) return null;

  return raw.data && typeof raw.data === "object"
    ? raw.data
    : raw.payload && typeof raw.payload === "object"
      ? raw.payload
      : raw;
}

function readPlateNumbers(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? "").trim()).filter(Boolean);
  }
  const text = String(value ?? "").trim();
  return text ? [text] : [];
}

function readVehicles(payload) {
  const list = payload?.vehicles ?? payload?.Vehicles;
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && typeof item === "object");
}

function readTargetObject(payload) {
  return String(payload?.target_object ?? payload?.targetObject ?? "").trim();
}

function isPersonTarget(payload) {
  return readTargetObject(payload) === "人";
}

/** ISO（如 2026-09-10T08:00:00Z）转为本地 YYYY-MM-DD HH:mm:ss */
function formatYxEventTime(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function readYxMessageMeta(payload, options = {}) {
  return {
    eventId: payload.event_id ?? payload.eventId ?? `yx-${Date.now()}`,
    alarmTime: formatYxEventTime(
      payload.recognized_at ?? payload.recognizedAt ?? payload.timestamp,
    ),
    droneName: String(
      options.droneName ?? payload.device_sn ?? payload.deviceSn ?? "",
    ).trim(),
    longitude: payload.longitude,
    latitude: payload.latitude,
  };
}

function readFaceResults(payload) {
  const list = payload?.face_results ?? payload?.faceResults;
  return Array.isArray(list) ? list : [];
}

function readFaceValues(face) {
  if (typeof face === "string" || typeof face === "number") {
    return readPlateNumbers(face);
  }
  if (!face || typeof face !== "object" || Array.isArray(face)) return [];
  return readPlateNumbers(
    face.value ??
      face.values ??
      face.name ??
      face.names ??
      face.user_name ??
      face.userName ??
      face.person_name ??
      face.personName ??
      face.recognize_name ??
      face.recognizeName ??
      face.ai_result ??
      face.aiResult ??
      face.result,
  );
}

function readFaceImageUrl(face) {
  if (!face || typeof face !== "object" || Array.isArray(face)) return "";
  return String(face.face_image_url ?? face.faceImageUrl ?? "").trim();
}

function buildFaceEvents(payload, options = {}) {
  const faces = readFaceResults(payload);
  if (!faces.length) return [];

  const meta = readYxMessageMeta(payload, options);

  return faces
    .map((face, index) => {
      const faceValues = readFaceValues(face);
      const faceImageUrl = readFaceImageUrl(face);
      if (!faceValues.length && !faceImageUrl) return null;

      const event = normalizeWarnEvent({
        id: `${meta.eventId}-${index}`,
        name: "人",
        aiResult: faceValues.join(","),
        alarmTime: meta.alarmTime,
        imageUrl: faceImageUrl,
        originalImageUrl: faceImageUrl,
        longitude: meta.longitude,
        latitude: meta.latitude,
        droneName: meta.droneName,
      });
      if (!event) return null;
      return { ...event, faceValues };
    })
    .filter(Boolean);
}

function buildVehicleEvents(payload, options = {}) {
  const vehicles = readVehicles(payload);
  if (!vehicles.length) return [];

  const meta = readYxMessageMeta(payload, options);
  const name = readTargetObject(payload) || "车牌识别";

  return vehicles
    .map((vehicle, index) => {
      const plateNumbers = readPlateNumbers(vehicle.plate_numbers ?? vehicle.plateNumbers);
      const vehicleImageUrl = String(
        vehicle.vehicle_image_url ?? vehicle.vehicleImageUrl ?? "",
      ).trim();
      if (!plateNumbers.length && !vehicleImageUrl) return null;

      const event = normalizeWarnEvent({
        id: `${meta.eventId}-${index}`,
        name,
        aiResult: plateNumbers.join(","),
        alarmTime: meta.alarmTime,
        imageUrl: vehicleImageUrl,
        originalImageUrl: vehicleImageUrl,
        longitude: meta.longitude,
        latitude: meta.latitude,
        droneName: meta.droneName,
      });
      if (!event) return null;
      return { ...event, plateNumbers };
    })
    .filter(Boolean);
}

/**
 * yx 无人机 MQTT（drone/{sn}/aiResult-yx）。
 * target_object 为「人」时按 face_results 拆开；其余按 vehicles 拆成车牌告警。
 * @param {unknown} msg
 * @param {{ droneName?: string }} [options]
 * @returns {Array<ReturnType<typeof normalizeWarnEvent> & { plateNumbers?: string[] }>}
 */
export function parseDroneAiResultYxMessage(msg, options = {}) {
  const payload = parseMqttPayload(msg);
  if (!payload || typeof payload !== "object") return [];

  if (isPersonTarget(payload)) {
    return buildFaceEvents(payload, options);
  }

  return buildVehicleEvents(payload, options);
}

/**
 * @param {ReturnType<typeof normalizeWarnEvent>} ev
 */
export function toAiRecognitionEvent(ev) {
  if (!ev) return null;

  const lng = ev.longitude;
  const lat = ev.latitude;
  let coord = "";
  if (
    lng != null &&
    lat != null &&
    Number.isFinite(Number(lng)) &&
    Number.isFinite(Number(lat))
  ) {
    coord = `${Number(lng).toFixed(6)}, ${Number(lat).toFixed(6)}`;
  }

  return {
    key: ev.id,
    type: ev.warnType || "—",
    time: ev.eventTime || "—",
    image: ev.imageUrl || "",
    previewImage: ev.imageUrl || "",
    result: ev.aiResult || "—",
    coord,
  };
}
