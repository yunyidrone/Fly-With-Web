import { ref } from "vue";
import { TaskService } from "@/api/task.js";
import { PersonGroupService } from "@/api/personGroup.js";
import { normalizeWarnDataToFlatEvents } from "@/utils/plan-algorithm-data.js";
import { mqttService } from "@/utils/mqtt-service.js";
import {
  buildDroneAiResultYxTopic,
  parseDroneAiResultYxMessage,
  resolveDroneSn,
  resolveDroneThirdPartyId,
  toAiRecognitionEvent,
} from "@/utils/drone-ai-result.js";

/** TODO: 联调完成后改为 false，仅 MQTT 推送触发弹窗 */
const TEST_ALERT_WITH_FIRST_HISTORY_ITEM = false;

/** @type {string[] | null} */
let cachedPersonGroupIds = null;
/** @type {Promise<string[]> | null} */
let personGroupIdsPromise = null;

function resetPersonGroupIdsCache() {
  cachedPersonGroupIds = null;
  personGroupIdsPromise = null;
}

async function resolvePersonGroupIds() {
  if (cachedPersonGroupIds) return cachedPersonGroupIds;

  if (!personGroupIdsPromise) {
    personGroupIdsPromise = PersonGroupService.getIds()
      .then((ids) => {
        cachedPersonGroupIds = ids;
        return ids;
      })
      .catch((error) => {
        personGroupIdsPromise = null;
        throw error;
      });
  }

  return personGroupIdsPromise;
}

/** @param {unknown} data alertCheck 返回的 data，仅用作弹窗识别结果 */
function resolveAlertCheckAiResult(data) {
  if (data == null) return "";
  if (typeof data === "string" || typeof data === "number") {
    return String(data).trim();
  }
  if (typeof data === "object") {
    const row = /** @type {Record<string, unknown>} */ (data);
    const text =
      row.aiResult ??
      row.recognizeResult ??
      row.recognitionResult ??
      row.result;
    return String(text ?? "").trim();
  }
  return "";
}

async function showAlertDetail(ev, alertDetail, alertDetailVisible) {
  if (!ev) return;
  alertDetail.value = ev;
  alertDetailVisible.value = true;
}

/**
 * @param {{ refreshDroneFromList?: (drone: Record<string, any> | null | undefined) => Promise<Record<string, any> | null | undefined> }} [options]
 */
export function useDroneAiRecognition(options = {}) {
  const { refreshDroneFromList } = options;
  const aiEvents = ref([]);
  const alertDetail = ref(null);
  const alertDetailVisible = ref(false);

  /** @type {string | null} */
  let activeYxTopic = null;
  let waitingThirdPartyId = false;
  let sessionId = 0;
  let starting = false;

  function clearSubscription() {
    if (activeYxTopic) {
      console.log("[AI识别] 取消订阅", activeYxTopic);
      mqttService.unsubscribe(activeYxTopic);
      activeYxTopic = null;
    }
    waitingThirdPartyId = false;
  }

  function resetEvents() {
    aiEvents.value = [];
  }

  function closeAlertDetail() {
    alertDetailVisible.value = false;
    alertDetail.value = null;
  }

  function prependEvent(ev) {
    const item = toAiRecognitionEvent(ev);
    if (!item) return;
    const exists = aiEvents.value.some((row) => row.key === item.key);
    if (exists) return;
    aiEvents.value = [item, ...aiEvents.value];
  }

  function patchAiEventRecognitionResult(eventKey, aiResult) {
    const text = String(aiResult ?? "").trim();
    const key = String(eventKey ?? "").trim();
    if (!key || !text) return;

    aiEvents.value = aiEvents.value.map((row) =>
      row.key === key ? { ...row, result: text } : row,
    );
  }

  async function tryShowAlertDetail(ev) {
    const resultValues = Array.isArray(ev?.plateNumbers)
      ? ev.plateNumbers
      : Array.isArray(ev?.faceValues)
        ? ev.faceValues
        : null;
    const normalizedValues = resultValues
      ? resultValues.map((item) => String(item ?? "").trim()).filter(Boolean)
      : null;
    const aiResult = normalizedValues
      ? normalizedValues.join(",")
      : String(ev?.aiResult ?? "").trim();
    const originalImageUrl = normalizedValues
      ? String(ev?.originalImageUrl ?? "").trim()
      : String(ev?.originalImageUrl ?? ev?.imageUrl ?? ev?.image ?? "").trim();
    if (!aiResult && !originalImageUrl) return;

    try {
      const groupIds = await resolvePersonGroupIds();
      const alertData = await TaskService.alertCheck({
        aiResult,
        name: String(ev?.name ?? ev?.warnType ?? ev?.type ?? "").trim(),
        originalImageUrl,
        groupIds,
        longitude: ev?.longitude ?? ev?.lng ?? null,
        latitude: ev?.latitude ?? ev?.lat ?? null,
      });
      const checkedAiResult = resolveAlertCheckAiResult(alertData);
      const finalAiResult = checkedAiResult || aiResult;
      patchAiEventRecognitionResult(ev?.id, finalAiResult);
      await showAlertDetail(
        {
          ...ev,
          aiResult: finalAiResult,
        },
        alertDetail,
        alertDetailVisible,
      );
    } catch (error) {
      console.warn("[AI识别] alertCheck 失败", error);
    }
  }

  async function handleMqttEvent(ev) {
    prependEvent(ev);
    await tryShowAlertDetail(ev);
  }

  async function loadWarningHistory(thirdPartyId) {
    const data = await TaskService.taskWarningPageQuery({
      thirdPartyId,
      current: 1,
      pageSize: 999,
    });
    const events = normalizeWarnDataToFlatEvents(data);
    aiEvents.value = events
      .map(toAiRecognitionEvent)
      .filter(Boolean);
    return events;
  }

  function subscribeYxAiResult(drone, currentSession) {
    if (currentSession !== sessionId) {
      console.log("[AI识别] 跳过订阅 aiResult-yx", {
        currentSession,
        sessionId,
      });
      return;
    }

    const sn = resolveDroneSn(drone);
    if (!sn) {
      console.log("[AI识别] 跳过订阅 aiResult-yx：无 SN", {
        droneName: drone?.name,
        droneId: drone?.id,
      });
      return;
    }

    const topic = buildDroneAiResultYxTopic(sn);
    if (activeYxTopic === topic) {
      console.log("[AI识别] 已订阅，跳过", topic);
      return;
    }

    if (activeYxTopic) {
      console.log("[AI识别] 取消订阅", activeYxTopic);
      mqttService.unsubscribe(activeYxTopic);
    }

    console.log("[AI识别] 订阅", topic, { sn, droneName: drone?.name });
    mqttService.subscribe(topic, (actualTopic, data) => {
      console.log("[AI识别] 收到消息", actualTopic, data);
      if (currentSession !== sessionId) return;
      const events = parseDroneAiResultYxMessage(data, { droneName: drone?.name });
      if (!events.length) return;
      void (async () => {
        for (const ev of events) {
          if (currentSession !== sessionId) return;
          await handleMqttEvent(ev);
        }
      })();
    });
    activeYxTopic = topic;
  }

  async function ensureMqttReady(currentSession) {
    await mqttService.ensureConnected();
    return currentSession === sessionId;
  }

  async function activateYxStream(drone, currentSession) {
    if (currentSession !== sessionId) return;

    void resolvePersonGroupIds().catch((error) => {
      console.warn("[AI识别] 人脸库 ID 加载失败", error);
    });

    if (!(await ensureMqttReady(currentSession))) return;

    subscribeYxAiResult(drone, currentSession);
  }

  /**
   * 有 thirdPartyId 时只补历史告警列表，实时消息统一走 aiResult-yx。
   * @param {string} thirdPartyId
   * @param {number} currentSession
   */
  async function loadHistoryForThirdParty(thirdPartyId, currentSession) {
    if (!thirdPartyId || currentSession !== sessionId) return;

    starting = true;
    try {
      let historyEvents = [];
      try {
        historyEvents = await loadWarningHistory(thirdPartyId);
      } catch (error) {
        console.warn("[AI识别] 告警历史加载失败", error);
        aiEvents.value = [];
      }

      if (currentSession !== sessionId) return;

      if (TEST_ALERT_WITH_FIRST_HISTORY_ITEM && historyEvents[0]) {
        await showAlertDetail(historyEvents[0], alertDetail, alertDetailVisible);
      }
    } finally {
      starting = false;
    }
  }

  /**
   * @param {Record<string, any> | null | undefined} drone
   * @param {{ tryRefreshList?: boolean }} [opts]
   */
  async function resolveDroneWithThirdPartyId(drone, opts = {}) {
    let currentDrone = drone;
    let thirdPartyId = resolveDroneThirdPartyId(currentDrone);

    if (!thirdPartyId && opts.tryRefreshList && refreshDroneFromList) {
      currentDrone = (await refreshDroneFromList(currentDrone)) || currentDrone;
      thirdPartyId = resolveDroneThirdPartyId(currentDrone);
    }

    return { drone: currentDrone, thirdPartyId };
  }

  /**
   * 打开视频弹窗时绑定：人脸和车牌都订阅 aiResult-yx。
   * @param {Record<string, any> | null | undefined} drone
   */
  async function bindDroneStream(drone) {
    const currentSession = ++sessionId;
    clearSubscription();
    resetEvents();
    closeAlertDetail();

    const { drone: currentDrone, thirdPartyId } = await resolveDroneWithThirdPartyId(drone, {
      tryRefreshList: true,
    });
    if (currentSession !== sessionId) return;

    if (thirdPartyId) {
      waitingThirdPartyId = false;
      await loadHistoryForThirdParty(thirdPartyId, currentSession);
    } else {
      waitingThirdPartyId = true;
    }

    if (currentSession !== sessionId) return;
    await activateYxStream(currentDrone, currentSession);
  }

  /**
   * 无人机列表/详情刷新后同步 thirdPartyId（仅补全「等待 thirdPartyId」场景）
   * @param {Record<string, any> | null | undefined} drone
   */
  async function syncDroneStream(drone) {
    if (starting || !waitingThirdPartyId) return;

    let currentDrone = drone;
    let thirdPartyId = resolveDroneThirdPartyId(currentDrone);

    if (!thirdPartyId && refreshDroneFromList) {
      currentDrone = (await refreshDroneFromList(currentDrone)) || currentDrone;
      thirdPartyId = resolveDroneThirdPartyId(currentDrone);
    }

    if (!thirdPartyId) {
      await activateYxStream(currentDrone, sessionId);
      return;
    }

    waitingThirdPartyId = false;
    await loadHistoryForThirdParty(thirdPartyId, sessionId);
    if (!activeYxTopic) {
      await activateYxStream(currentDrone, sessionId);
    }
  }

  /** 关闭视频弹窗：取消 MQTT 订阅并清空列表 */
  function unbindDroneStream() {
    sessionId += 1;
    starting = false;
    clearSubscription();
    resetEvents();
    closeAlertDetail();
    resetPersonGroupIdsCache();
  }
  return {
    aiEvents,
    alertDetail,
    alertDetailVisible,
    closeAlertDetail,
    bindDroneStream,
    syncDroneStream,
    unbindDroneStream,
  };
}
