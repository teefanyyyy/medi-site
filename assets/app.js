const WEEKDAYS = [ "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday" ];

const DAY_COLORS = [ "#398ac5", "#37a483", "#8869c5", "#d38c46", "#d2677f", "#4b9ba8", "#7889a1" ];

const db = window.meditube?.client;

let doses = [];

let dataState = "loading";

let lastSyncedAt = null;

let historyEvents = [];

let historyStats = null;

let historyState = "loading";

let device = null;

let deviceState = "loading";

let firmwareRelease = null;

let firmwareCommand = null;

let deviceControlCommand = null;

let cameraPreviewSession = null;

let cameraPreviewLoading = false;

let cameraPreviewConnecting = false;

let cameraPreviewSocket = null;

let cameraPreviewSocketSessionId = null;

let cameraPreviewObjectUrl = null;

let cameraPreviewSuppressedSessionId = null;

let cameraPreviewReconnectAttempts = 0;

let currentProfile = null;

const $ = selector => document.querySelector(selector);

const $$ = selector => [ ...document.querySelectorAll(selector) ];

function esc(value) {
    const entities = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    };
    return String(value).replace(/[&<>"']/g, char => entities[char]);
}

function timeLabel(time) {
    const [hours, minutes] = time.split(":").map(Number);
    const hour12 = (hours + 11) % 12 + 1;
    const suffix = hours >= 12 ? "PM" : "AM";
    return `${hour12}:${String(minutes).padStart(2, "0")} ${suffix}`;
}

function statusClass(status) {
    return status === "Completed" ? "" : "pending";
}

function toast(message) {
    const element = $("#toast");
    element.textContent = message;
    element.classList.add("show");
    clearTimeout(window.toastTimer);
    window.toastTimer = setTimeout(() => element.classList.remove("show"), 2600);
}

function rpcError(error, fallback) {
    return new Error(error?.message || fallback);
}

async function saveScheduleToServer(dose) {
    const {data: data, error: error} = await db.rpc("save_schedule", {
        p_id: dose.id || null,
        p_compartment: dose.compartment,
        p_medication_name: dose.name,
        p_dosage: dose.dosage,
        p_scheduled_time: `${dose.time}:00`
    });
    if (error) throw rpcError(error, "Unable to save schedule");
    if (!data?.ok) throw new Error(data?.message || "Unable to save schedule");
}

async function clearScheduleOnServer(id) {
    const {data: data, error: error} = await db.rpc("clear_schedule", {
        p_schedule_id: id
    });
    if (error) throw rpcError(error, "Unable to clear schedule");
    if (!data?.ok) throw new Error(data?.message || "Unable to clear schedule");
}

async function markCompleteOnServer(dose) {
    const {data: data, error: error} = await db.rpc("complete_dose", {
        p_schedule_id: dose.id
    });
    if (error) throw rpcError(error, "Unable to mark dose complete");
    if (!data?.ok) throw new Error(data?.message || "Unable to mark dose complete");
}

async function loadScheduleFromServer() {
    try {
        const {data: data, error: error} = await db.rpc("get_schedule");
        if (error) throw error;
        if (!Array.isArray(data)) throw new Error("Unexpected response from get_schedule");
        doses = data.map(row => ({
            id: row.id,
            compartment: Number(row.compartment),
            dayOfWeek: Number(row.day_of_week),
            doseSlot: Number(row.dose_slot),
            name: row.medication_name,
            dosage: row.dosage,
            time: String(row.scheduled_time).slice(0, 5),
            color: DAY_COLORS[Number(row.day_of_week) - 1],
            status: row.status || "Pending"
        }));
        dataState = "ready";
        lastSyncedAt = new Date;
    } catch (error) {
        dataState = "error";
    }
    renderAll();
    loadHistoryFromServer();
    return dataState === "ready";
}

async function loadHistoryFromServer() {
    try {
        const {data: data, error: error} = await db.rpc("dose_history");
        if (error) throw error;
        if (!data?.ok || !Array.isArray(data.events)) {
            throw new Error("Unexpected response from dose_history");
        }
        historyEvents = data.events;
        historyStats = data.stats;
        historyState = "ready";
    } catch (error) {
        historyState = "error";
    }
    renderHistory();
    renderOverview(sortedByTime());
    return historyState === "ready";
}

async function loadDeviceStatus() {
    try {
        const {data: data, error: error} = await db.rpc("device_status");
        if (error) throw error;
        if (!data?.ok) throw new Error("Unexpected response from device_status");
        device = data;
        deviceState = "ready";
    } catch (error) {
        deviceState = "error";
    }
    renderDevice();
    return deviceState === "ready";
}

async function loadFirmwareAdmin() {
    const panel = $("#firmwareAdminPanel");
    if (!panel) return;
    panel.hidden = currentProfile?.role !== "admin";
    if (panel.hidden) return;
    const [releaseResult, commandResult] = await Promise.all([ db.from("firmware_releases").select("id, version, created_at").eq("published", true).maybeSingle(), db.from("device_firmware_commands").select("status, attempts, error_message, requested_at, firmware_releases!device_firmware_commands_release_id_fkey(version)").order("requested_at", {
        ascending: false
    }).limit(1).maybeSingle() ]);
    if (releaseResult.error || commandResult.error) {
        $("#firmwareReleaseStatus").textContent = releaseResult.error?.message || commandResult.error?.message || "Firmware status could not be loaded.";
        $("#firmwareCommandStatus").textContent = "Check that the firmware OTA migration has been applied.";
        $("#installFirmwareButton").disabled = true;
        return;
    }
    firmwareRelease = releaseResult.data;
    firmwareCommand = commandResult.data;
    $("#firmwareReleaseStatus").textContent = firmwareRelease ? `Published release: ${firmwareRelease.version}` : "No firmware release has been published.";
    if (!firmwareCommand) {
        $("#firmwareCommandStatus").textContent = "No update requested.";
    } else {
        const version = firmwareCommand.firmware_releases?.version || "unknown version";
        const message = firmwareCommand.error_message ? ` · ${firmwareCommand.error_message}` : "";
        $("#firmwareCommandStatus").textContent = `${version}: ${firmwareCommand.status} (attempts ${firmwareCommand.attempts})${message}`;
    }
    const active = [ "pending", "downloading" ].includes(firmwareCommand?.status);
    $("#installFirmwareButton").disabled = !firmwareRelease || active;
    $("#cancelFirmwareButton").hidden = firmwareCommand?.status !== "pending";
}

function manilaDateTimeInputValue() {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Manila",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
    }).formatToParts(new Date).reduce((result, part) => {
        result[part.type] = part.value;
        return result;
    }, {});
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

async function loadDeviceControl() {
    const panel = $("#deviceControlPanel");
    if (!panel) return;
    panel.hidden = currentProfile?.role !== "admin";
    if (panel.hidden) return;
    const {data: data, error: error} = await db.from("device_control_commands").select("id, command_type, status, local_time, result_message, requested_at, updated_at").eq("device_id", "MT-ESP32-001").order("requested_at", {
        ascending: false
    }).limit(1).maybeSingle();
    if (error) {
        $("#deviceControlStatus").textContent = "Device controls are unavailable. Check that migration 006 is applied.";
        $("#setDeviceRtcButton").disabled = true;
        $("#requestOwnerFaceButton").disabled = true;
        $("#cancelDeviceControlButton").hidden = true;
        return;
    }
    deviceControlCommand = data;
    if (!$("#deviceRtcTime").value) {
        $("#deviceRtcTime").value = manilaDateTimeInputValue();
    }
    const active = [ "pending", "awaiting_confirmation" ].includes(deviceControlCommand?.status);
    const typeLabel = deviceControlCommand?.command_type === "set_rtc" ? "Clock setting" : "Owner face enrollment";
    const statusText = {
        pending: deviceControlCommand?.command_type === "set_rtc" ? "Waiting for the online dispenser to set its clock." : "Waiting for the dispenser to prepare face enrollment.",
        awaiting_confirmation: "Ready for confirmation. Close the flap if it is open, then open it once.",
        completed: deviceControlCommand?.result_message || `${typeLabel} completed.`,
        failed: deviceControlCommand?.result_message || `${typeLabel} could not be completed.`,
        cancelled: "The device request was cancelled."
    };
    $("#deviceControlStatus").textContent = deviceControlCommand ? `${typeLabel}: ${statusText[deviceControlCommand.status] || deviceControlCommand.status}` : "No device setup requests yet.";
    $("#setDeviceRtcButton").disabled = active;
    $("#requestOwnerFaceButton").disabled = active;
    $("#cancelDeviceControlButton").hidden = !active;
}

async function submitDeviceControl(action, payload) {
    if (currentProfile?.role !== "admin") {
        toast("Administrator access is required for device setup.");
        return;
    }
    if ([ "pending", "awaiting_confirmation" ].includes(deviceControlCommand?.status)) {
        toast("Resolve or cancel the current device request first.");
        return;
    }
    $("#setDeviceRtcButton").disabled = true;
    $("#requestOwnerFaceButton").disabled = true;
    $("#deviceControlStatus").textContent = "Sending request to the dispenser…";
    try {
        const {error: error} = await db.rpc("request_device_control", {
            p_action: action,
            p_payload: payload
        });
        if (error) throw rpcError(error, "Device request could not be sent.");
        toast(action === "set_rtc" ? "Clock setting requested." : "Face enrollment requested.");
        await loadDeviceControl();
    } catch (error) {
        $("#deviceControlStatus").textContent = error?.message || "Device request could not be sent.";
    } finally {
        $("#setDeviceRtcButton").disabled = false;
        $("#requestOwnerFaceButton").disabled = false;
        await loadDeviceControl();
    }
}

async function cancelDeviceControl() {
    if (currentProfile?.role !== "admin" || ![ "pending", "awaiting_confirmation" ].includes(deviceControlCommand?.status)) {
        return;
    }
    const {error: error} = await db.rpc("cancel_device_control", {
        p_command_id: deviceControlCommand.id
    });
    if (error) {
        $("#deviceControlStatus").textContent = error.message;
        return;
    }
    toast("Device request cancelled.");
    await loadDeviceControl();
}

async function setDeviceRtc() {
    const localTime = $("#deviceRtcTime").value;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(localTime)) {
        toast("Choose a valid date and time in Asia/Manila.");
        return;
    }
    await submitDeviceControl("set_rtc", {
        local_time: `${localTime}:00`
    });
}

async function requestOwnerFaceEnrollment() {
    if (!window.confirm("Request owner face enrollment? The device will only capture after the physical flap is opened to confirm. The face template stays on the dispenser.")) {
        return;
    }
    await submitDeviceControl("enroll_owner", {});
}

function closeCameraPreviewSocket() {
    const socket = cameraPreviewSocket;
    cameraPreviewSocket = null;
    cameraPreviewSocketSessionId = null;
    cameraPreviewConnecting = false;
    if (socket && socket.readyState < WebSocket.CLOSING) {
        socket.close(1e3, "Preview stopped");
    }
    if (cameraPreviewObjectUrl) {
        URL.revokeObjectURL(cameraPreviewObjectUrl);
        cameraPreviewObjectUrl = null;
    }
    $("#cameraPreviewImage").removeAttribute("src");
    $("#cameraPreviewFrame").hidden = true;
}

async function cameraPreviewErrorMessage(error) {
    if (error?.context instanceof Response) {
        const responseText = await error.context.clone().text();
        try {
            const body = JSON.parse(responseText);
            if (typeof body?.error === "string") return body.error;
        } catch {}
    }
    return error?.message || "A secure camera connection could not be opened.";
}

async function connectCameraPreview(session) {
    if (cameraPreviewConnecting || cameraPreviewSocketSessionId === session.id && cameraPreviewSocket && cameraPreviewSocket.readyState <= WebSocket.OPEN) {
        return;
    }
    cameraPreviewConnecting = true;
    cameraPreviewSocketSessionId = session.id;
    try {
        const {data: data, error: error} = await db.functions.invoke("camera-preview", {
            body: {
                session_id: session.id
            }
        });
        if (error) throw error;
        if (!data?.websocket_url || !data?.token) {
            throw new Error("The secure camera relay returned an invalid connection.");
        }
        if (cameraPreviewSession?.id !== session.id || ![ "requested", "active" ].includes(cameraPreviewSession.status)) {
            return;
        }
        const socket = new WebSocket(`${data.websocket_url}?token=${encodeURIComponent(data.token)}`);
        cameraPreviewSocket = socket;
        socket.binaryType = "arraybuffer";
        socket.onopen = () => {
            if (cameraPreviewSocket !== socket) return;
            cameraPreviewConnecting = false;
            $("#cameraPreviewStatus").textContent = "Camera is on. Live preview is connected.";
        };
        socket.onmessage = event => {
            if (cameraPreviewSocket !== socket || typeof event.data === "string") return;
            const previousUrl = cameraPreviewObjectUrl;
            const frame = new Blob([ event.data ], {
                type: "image/jpeg"
            });
            cameraPreviewObjectUrl = URL.createObjectURL(frame);
            cameraPreviewReconnectAttempts = 0;
            const image = $("#cameraPreviewImage");
            image.src = cameraPreviewObjectUrl;
            if (previousUrl) {
                window.setTimeout(() => URL.revokeObjectURL(previousUrl), 1e3);
            }
            $("#cameraPreviewFrame").hidden = false;
            $("#cameraPreviewStatus").textContent = "Camera is on. Live preview is connected.";
        };
        socket.onerror = () => {
            socket.close();
        };
        socket.onclose = () => {
            if (cameraPreviewSocket !== socket) return;
            cameraPreviewSocket = null;
            cameraPreviewSocketSessionId = null;
            cameraPreviewConnecting = false;
            if (cameraPreviewObjectUrl) {
                URL.revokeObjectURL(cameraPreviewObjectUrl);
                cameraPreviewObjectUrl = null;
            }
            $("#cameraPreviewImage").removeAttribute("src");
            $("#cameraPreviewFrame").hidden = true;
            if ([ "requested", "active" ].includes(cameraPreviewSession?.status)) {
                cameraPreviewReconnectAttempts += 1;
                if (cameraPreviewReconnectAttempts <= 3) {
                    $("#cameraPreviewStatus").textContent = "Reconnecting to the dispenser camera…";
                    setTimeout(loadCameraPreview, cameraPreviewReconnectAttempts * 1e3);
                } else {
                    $("#cameraPreviewStatus").textContent = "The live camera disconnected. Stop this session and start a new one to try again.";
                }
            }
        };
    } catch (error) {
        cameraPreviewConnecting = false;
        cameraPreviewSocketSessionId = null;
        $("#cameraPreviewStatus").textContent = await cameraPreviewErrorMessage(error);
    }
}

async function loadCameraPreview() {
    const panel = $("#cameraPreviewPanel");
    if (!panel) return;
    panel.hidden = currentProfile?.role !== "admin";
    if (panel.hidden || document.visibilityState === "hidden" || !$("#page-settings")?.classList.contains("active-page")) {
        closeCameraPreviewSocket();
        return;
    }
    if (cameraPreviewLoading) return;
    cameraPreviewLoading = true;
    try {
        const {data: data, error: error} = await db.from("camera_preview_sessions").select("id, status, requested_at, expires_at, result_message").eq("device_id", "MT-ESP32-001").order("requested_at", {
            ascending: false
        }).limit(1).maybeSingle();
        if (error) throw error;
        if (cameraPreviewSession?.id !== data?.id) {
            cameraPreviewReconnectAttempts = 0;
            closeCameraPreviewSocket();
        }
        cameraPreviewSession = data;
        const startButton = $("#startCameraPreviewButton");
        const stopButton = $("#stopCameraPreviewButton");
        const status = $("#cameraPreviewStatus");
        const active = [ "requested", "active" ].includes(data?.status) && Date.parse(data.expires_at) > Date.now();
        startButton.disabled = active;
        stopButton.hidden = !active;
        if (!data) {
            closeCameraPreviewSocket();
            status.textContent = "Live camera is off.";
            return;
        }
        if (!active) {
            closeCameraPreviewSocket();
            status.textContent = data.result_message || (data.status === "expired" || Date.parse(data.expires_at) <= Date.now() ? "Live camera ended automatically." : "Live camera is off.");
            return;
        }
        if (data.status === "requested") {
            closeCameraPreviewSocket();
            status.textContent = "Waiting for the online dispenser to start the live camera. It will end automatically within 60 seconds.";
            return;
        }
        if (cameraPreviewSuppressedSessionId === data.id) {
            closeCameraPreviewSocket();
            status.textContent = "Live camera is stopped in this browser. Stop the session or wait for it to expire before starting another.";
            return;
        }
        const secondsLeft = Math.max(0, Math.ceil((Date.parse(data.expires_at) - Date.now()) / 1e3));
        status.textContent = `Starting live camera. Automatically stopping in ${secondsLeft} seconds.`;
        await connectCameraPreview(data);
    } catch (error) {
        $("#cameraPreviewStatus").textContent = error?.message || "Camera preview status could not be loaded. Check that migration 007 is applied.";
        $("#startCameraPreviewButton").disabled = true;
        $("#stopCameraPreviewButton").hidden = true;
    } finally {
        cameraPreviewLoading = false;
    }
}

async function startCameraPreview() {
    if (currentProfile?.role !== "admin") {
        toast("Administrator access is required for camera preview.");
        return;
    }
    if (!window.confirm("Start a private live camera session? The stream is visible to an administrator only, stops if you stop it or leave Settings, and automatically ends after 60 seconds. Frames pass through the secure relay without being saved.")) {
        return;
    }
    $("#startCameraPreviewButton").disabled = true;
    $("#cameraPreviewStatus").textContent = "Requesting live camera…";
    try {
        const {error: error} = await db.rpc("request_camera_preview");
        if (error) throw error;
        await loadCameraPreview();
    } catch (error) {
        $("#cameraPreviewStatus").textContent = error?.message || "Camera preview could not be requested.";
        $("#startCameraPreviewButton").disabled = false;
    }
}

async function stopCameraPreview(silent = false) {
    const sessionId = cameraPreviewSession?.id;
    if (currentProfile?.role !== "admin" || !sessionId || ![ "requested", "active" ].includes(cameraPreviewSession.status)) {
        return;
    }
    cameraPreviewSuppressedSessionId = sessionId;
    cameraPreviewSession.status = "stopped";
    closeCameraPreviewSocket();
    $("#stopCameraPreviewButton").disabled = true;
    const {error: error} = await db.rpc("stop_camera_preview", {
        p_session_id: sessionId
    });
    if (error) {
        $("#cameraPreviewStatus").textContent = error.message;
        $("#stopCameraPreviewButton").disabled = false;
        return;
    }
    if (!silent) toast("Live camera stopped.");
    await loadCameraPreview();
}

function stopCameraPreviewOnExit() {
    if (currentProfile?.role !== "admin" || ![ "requested", "active" ].includes(cameraPreviewSession?.status)) {
        return;
    }
    const sessionId = cameraPreviewSession.id;
    cameraPreviewSuppressedSessionId = sessionId;
    cameraPreviewSession.status = "stopped";
    closeCameraPreviewSocket();
    db.rpc("stop_camera_preview", {
        p_session_id: sessionId
    });
}

async function publishFirmwareRelease(event) {
    event.preventDefault();
    if (currentProfile?.role !== "admin") {
        toast("Administrator access is required to publish firmware.");
        return;
    }
    const version = $("#firmwareVersion").value.trim();
    const file = $("#firmwareFile").files[0];
    if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version) || !file || !file.name.toLowerCase().endsWith(".bin")) {
        toast("Enter a version such as 1.2.0 and choose a .bin firmware image.");
        return;
    }
    if (file.size < 1 || file.size > 5242880) {
        toast("The firmware image exceeds the 5 MB OTA partition limit.");
        return;
    }
    if (!window.crypto?.subtle) {
        toast("Secure firmware hashing is unavailable in this browser.");
        return;
    }
    const button = $("#publishFirmwareButton");
    button.disabled = true;
    $("#firmwareReleaseStatus").textContent = "Validating and uploading firmware…";
    const storagePath = `${version}/firmware.bin`;
    let uploaded = false;
    try {
        const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
        const sha256 = [ ...new Uint8Array(digest) ].map(byte => byte.toString(16).padStart(2, "0")).join("");
        const {error: uploadError} = await db.storage.from("firmware-releases").upload(storagePath, file, {
            contentType: "application/octet-stream",
            upsert: false
        });
        if (uploadError) throw uploadError;
        uploaded = true;
        const {error: publishError} = await db.rpc("publish_firmware_release", {
            p_version: version,
            p_storage_path: storagePath,
            p_sha256: sha256,
            p_file_size: file.size
        });
        if (publishError) {
            const {error: cleanupError} = await db.storage.from("firmware-releases").remove([ storagePath ]);
            if (cleanupError) {
                throw new Error(`${publishError.message} The uploaded file could not be removed.`);
            }
            uploaded = false;
            throw publishError;
        }
        uploaded = false;
        $("#firmwareReleaseForm").reset();
        toast(`Firmware ${version} published.`);
        await loadFirmwareAdmin();
    } catch (error) {
        const cleanup = uploaded ? " The uploaded file may remain in private Storage; remove it before retrying this version." : "";
        $("#firmwareReleaseStatus").textContent = `${error?.message || "Firmware release could not be published."}${cleanup}`;
    } finally {
        button.disabled = false;
    }
}

async function requestFirmwareInstall() {
    if (currentProfile?.role !== "admin" || !firmwareRelease) {
        toast("Administrator access is required to request an update.");
        return;
    }
    if (!window.confirm(`Request installation of firmware ${firmwareRelease.version}? The dispenser will restart after it verifies the update and reaches a safe idle window.`)) {
        return;
    }
    const button = $("#installFirmwareButton");
    button.disabled = true;
    const {error: error} = await db.from("device_firmware_commands").insert({
        release_id: firmwareRelease.id,
        device_id: "MT-ESP32-001"
    });
    if (error) {
        $("#firmwareCommandStatus").textContent = error.message;
        button.disabled = false;
        return;
    }
    toast(`Update requested for ${firmwareRelease.version}.`);
    await loadFirmwareAdmin();
}

async function cancelFirmwareInstall() {
    if (currentProfile?.role !== "admin" || firmwareCommand?.status !== "pending") {
        return;
    }
    const {error: error} = await db.rpc("cancel_firmware_update", {
        p_command_id: firmwareCommand.id
    });
    if (error) {
        $("#firmwareCommandStatus").textContent = error.message;
        return;
    }
    toast("Pending firmware update cancelled.");
    await loadFirmwareAdmin();
}

function agoLabel(seconds) {
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
    return `${Math.floor(seconds / 86400)} d ago`;
}

function wifiQuality(rssi) {
    if (rssi >= -60) return "Strong";
    if (rssi >= -70) return "Good";
    if (rssi >= -80) return "Fair";
    return "Weak";
}

function renderDevice() {
    const setText = (selector, text) => {
        $(selector).textContent = text;
    };
    const hasData = deviceState === "ready" && device?.has_data === true;
    const online = hasData && device.online === true;
    const none = "Not reported";
    let pill = "Checking…";
    if (deviceState === "error") pill = "Status unavailable"; else if (deviceState === "ready") pill = !hasData ? "Waiting for device" : online ? "Online" : "Offline";
    const dotColor = online ? "" : deviceState === "error" ? "#e5484d" : "#9ca3af";
    const percent = hasData ? device.battery_percent : null;
    const voltage = hasData ? device.battery_voltage : null;
    const rssi = hasData ? device.wifi_rssi : null;
    const firmware = hasData && device.firmware ? device.firmware : none;
    const batteryText = percent != null ? `${percent}%` : voltage != null ? `${voltage.toFixed(2)} V` : none;
    const wifiText = rssi != null ? `${wifiQuality(rssi)} (${rssi} dBm)` : none;
    const heartbeat = hasData ? `${agoLabel(device.seconds_ago)} · ${device.received_at}` : "No heartbeat received";
    setText("#deviceOverviewPill", pill);
    setText("#devOverviewFirmware", `Firmware: ${hasData && device.firmware ? device.firmware : "not reported"}`);
    setText("#devOverviewWifi", rssi != null ? `Wi-Fi: ${rssi} dBm` : "Wi-Fi: not reported");
    setText("#devOverviewSignal", rssi != null ? wifiQuality(rssi) : none);
    setText("#heartbeat", heartbeat);
    setText("#devBatteryValue", percent != null ? `${percent}%` : voltage != null ? `${voltage.toFixed(2)} V` : "—");
    setText("#devBatteryFoot", !hasData ? "No device data yet" : online ? "Reported by the device" : "Last known value · device offline");
    $("#devBatteryBar").style.width = percent != null ? `${Math.min(100, Math.max(0, percent))}%` : "0%";
    setText("#devicePillText", pill);
    $("#devicePillDot").style.background = dotColor;
    setText("#devConnection", pill);
    $("#devConnection").className = online ? "green-text" : "";
    setText("#devFirmware", firmware);
    setText("#devBattery", batteryText);
    setText("#devWifi", wifiText);
    setText("#deviceHeartbeat", heartbeat);
    setText("#telemetrySubtitle", hasData ? `Last reading ${device.received_at}${online ? "" : " · device is offline"}` : "Latest reading reported by the ESP32");
    setText("#telVoltage", voltage != null ? `${voltage.toFixed(2)} V` : "—");
    setText("#telVoltageNote", hasData ? percent != null ? `${percent}% charge` : "Reported by device" : "No data yet");
    setText("#telRssi", rssi != null ? `${rssi} dBm` : "—");
    setText("#telRssiNote", rssi != null ? `${wifiQuality(rssi)} signal` : hasData ? none : "No data yet");
    setText("#telDoor", hasData && device.door_state ? device.door_state : "—");
    setText("#telDoorNote", hasData ? device.door_state ? "Reported by device" : none : "No data yet");
    setText("#telMotor", hasData && device.motor_state ? device.motor_state : "—");
    setText("#telMotorNote", hasData ? device.motor_state ? "Reported by device" : none : "No data yet");
}

function statusPill(dose, tag = "span") {
    return `<${tag} class="status-pill ${statusClass(dose.status)}">${dose.status}</${tag}>`;
}

function doseRowHtml(dose) {
    return `\n    <div class="dose-row">\n      <div class="dose-color" style="--day-color:${dose.color}">${String(dose.compartment).padStart(2, "0")}</div>\n      <div class="dose-main">\n        <b>${esc(dose.name)}</b>\n        <small>Pocket ${dose.compartment} · ${esc(dose.dosage)}</small>\n      </div>\n      <div class="dose-time">\n        <b>${timeLabel(dose.time)}</b>\n        ${statusPill(dose, "small")}\n      </div>\n    </div>`;
}

function scheduleTableHtml(sortedDoses) {
    const currentDay = manilaWeekday();
    const rows = [ ...sortedDoses ].sort((a, b) => a.compartment - b.compartment).map(dose => {
        const completionAction = dose.dayOfWeek === currentDay && dose.status !== "Completed" ? `<button class="table-action" data-edit="${dose.id}">Mark done</button>` : "";
        return `\n        <tr>\n          <td><b>${esc(dose.name)}</b></td>\n          <td>${WEEKDAYS[dose.dayOfWeek - 1]} · Dose ${dose.doseSlot}</td>\n          <td>Pocket ${dose.compartment}</td>\n          <td>${timeLabel(dose.time)}</td>\n          <td>${esc(dose.dosage)}</td>\n          <td>\n            ${completionAction}\n            <button class="table-action" data-edit-schedule="${dose.id}">Edit</button>\n            <button class="table-action" data-clear-schedule="${dose.id}">Clear</button>\n          </td>\n        </tr>`;
    }).join("");
    return `\n    <table class="data-table">\n      <thead>\n        <tr>\n          <th>MEDICATION</th><th>DAY / SLOT</th><th>POCKET</th><th>TIME</th>\n          <th>DOSAGE</th><th>ACTION</th>\n        </tr>\n      </thead>\n      <tbody>${rows || `<tr><td colspan="6">${doses.length ? "No medication schedules are currently active." : "No medication scheduled yet."}</td></tr>`}</tbody>\n    </table>`;
}

function compartmentCardHtml(number) {
    const dose = doses.find(item => Number(item.compartment) === number);
    const slot = (number - 1) % 4 + 1;
    const label = dose ? `Pocket ${String(number).padStart(2, "0")}, dose ${slot}, ${dose.name}, ${dose.dosage}, ${timeLabel(dose.time)}` : `Pocket ${String(number).padStart(2, "0")}, dose ${slot}, empty, tap to add`;
    return `\n    <button type="button" class="pocket-card ${dose ? "is-scheduled" : ""}" data-pocket="${number}" aria-label="${esc(label)}">\n      <span class="pocket-card-number">${String(number).padStart(2, "0")}</span>\n      <span class="pocket-card-time">${dose ? timeLabel(dose.time) : "＋ Add"}</span>\n      <span class="pocket-card-info">\n        <small>Dose ${slot}</small>\n        <b>${dose ? esc(dose.name) : "Empty · Tap + to add"}</b>\n        ${dose ? `<span>${esc(dose.dosage)}</span>` : ""}\n      </span>\n    </button>`;
}

function compartmentDayHtml(day) {
    const start = day * 4 + 1;
    const cards = Array.from({
        length: 4
    }, (_, slot) => compartmentCardHtml(start + slot)).join("");
    return `\n    <section class="compartment-day" aria-labelledby="compartment-day-${day + 1}">\n      <header class="compartment-day-heading">\n        <h2 id="compartment-day-${day + 1}">${WEEKDAYS[day]}</h2>\n        <span>${doses.filter(dose => dose.dayOfWeek === day + 1).length} of 4 scheduled</span>\n      </header>\n      <div class="compartment-day-grid">${cards}</div>\n    </section>`;
}

function scheduleWheelHtml() {
    const currentDay = manilaWeekday();
    return Array.from({
        length: 28
    }, (_, index) => {
        const compartment = index + 1;
        const dose = doses.find(item => Number(item.compartment) === compartment);
        const day = Math.floor(index / 4);
        const slot = index % 4 + 1;
        const completionClass = dose?.dayOfWeek === currentDay && dose.status === "Completed" ? " is-completed" : "";
        const scheduledClass = dose ? " is-scheduled" : "";
        const label = `${WEEKDAYS[day]}, dose ${slot}, pocket ${compartment}${dose ? `, ${dose.name} at ${timeLabel(dose.time)}` : ", empty"}`;
        return `<button type="button" class="wheel-pocket${scheduledClass}${completionClass}" data-pocket="${compartment}" style="--pocket-index:${index};--day-color:${DAY_COLORS[day]}" aria-label="${esc(label)}" title="${esc(label)}">${compartment}</button>`;
    }).join("");
}

function miniTrayHtml() {
    return Array.from({
        length: 28
    }, (_, index) => {
        const compartment = index + 1;
        const day = Math.floor(index / 4);
        const dose = doses.find(item => Number(item.compartment) === compartment);
        const activeClass = dose ? " is-scheduled" : "";
        return `<span class="mini-pocket${activeClass}" style="--pocket-index:${index};--day-color:${DAY_COLORS[day]}" aria-hidden="true"></span>`;
    }).join("");
}

function scheduleLegendHtml() {
    return WEEKDAYS.map((day, index) => {
        const count = doses.filter(dose => dose.dayOfWeek === index + 1).length;
        return `<div class="schedule-day-key" style="--day-color:${DAY_COLORS[index]}"><i></i><span>${day}</span><b>${count} / 4</b></div>`;
    }).join("");
}

function activityItemHtml(event) {
    return `\n    <div class="activity-item">\n      <span class="activity-icon">${event.icon}</span>\n      <div><b>${esc(event.title)}</b><small>${esc(event.detail)}</small></div>\n      <span class="activity-time">${event.time}</span>\n    </div>`;
}

function eventLabel(event) {
    const text = String(event.event_type).replace(/_/g, " ");
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function activityFromEvent(event) {
    const medication = event.medication_name || "Medication";
    return {
        icon: event.completed ? "✓" : "•",
        title: event.completed ? `${medication} marked complete` : `${eventLabel(event)}: ${medication}`,
        detail: `Pocket ${event.compartment} · ${event.source}`,
        time: event.time
    };
}

function historyTableHtml() {
    const rows = historyEvents.map(event => `\n        <tr data-status="${event.completed ? "Completed" : "Other"}">\n          <td>${esc(event.date)} · ${esc(event.time)}</td>\n          <td><b>${esc(event.medication_name || "—")}</b><br /><small class="muted">${esc(eventLabel(event))}</small></td>\n          <td>${event.compartment}</td>\n          <td>${event.completed ? '<span class="status-pill">Completed</span>' : `<span class="status-pill pending">${esc(eventLabel(event))}</span>`}</td>\n          <td>${esc(event.source)}</td>\n        </tr>`).join("");
    return `\n    <table class="data-table">\n      <thead>\n        <tr>\n          <th>DATE / TIME</th><th>EVENT</th><th>POCKET</th><th>STATUS</th><th>SOURCE</th>\n        </tr>\n      </thead>\n      <tbody>${rows || `<tr><td colspan="5">${historyState === "error" ? "Dose history could not be loaded." : historyState === "loading" ? "Loading…" : "No dose events recorded yet."}</td></tr>`}</tbody>\n    </table>`;
}

function applyHistoryFilter() {
    const selected = $("#historyFilter").value;
    $$("#historyTable tbody tr[data-status]").forEach(row => {
        row.style.display = selected === "all" || row.dataset.status === selected ? "" : "none";
    });
}

function renderHistory() {
    const ready = historyState === "ready" && historyStats;
    const dash = "—";
    $("#historyTable").innerHTML = historyTableHtml();
    applyHistoryFilter();
    $("#histTotal").textContent = ready ? historyStats.total : dash;
    $("#histTotalFoot").textContent = ready ? "All recorded events" : historyState === "error" ? "Database unavailable" : "Loading…";
    $("#histDone").textContent = ready ? historyStats.completed : dash;
    $("#histDoneFoot").textContent = ready ? `${historyStats.completed_today} completed today` : dash;
    $("#histPending").textContent = ready ? historyStats.pending_today : dash;
    $("#histPendingFoot").textContent = ready ? "Still to be completed today" : dash;
}

function sortedByTime() {
    return [ ...doses ].sort((a, b) => a.time.localeCompare(b.time));
}

function minutesNow() {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Manila",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
    }).formatToParts(new Date);
    const hour = Number(parts.find(part => part.type === "hour").value);
    const minute = Number(parts.find(part => part.type === "minute").value);
    return hour * 60 + minute;
}

function manilaWeekday() {
    const weekday = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Manila",
        weekday: "short"
    }).format(new Date);
    const weekdays = {
        Mon: 1,
        Tue: 2,
        Wed: 3,
        Thu: 4,
        Fri: 5,
        Sat: 6,
        Sun: 7
    };
    return weekdays[weekday];
}

function minutesOf(time) {
    const [hours, minutes] = time.split(":").map(Number);
    return hours * 60 + minutes;
}

function upcomingDoses(sortedDoses) {
    const now = minutesNow();
    return sortedDoses.filter(dose => dose.status !== "Completed" && minutesOf(dose.time) > now);
}

function countdownLabel(dose) {
    const diff = minutesOf(dose.time) - minutesNow();
    const pad = n => String(n).padStart(2, "0");
    return `${pad(Math.floor(diff / 60))}h ${pad(diff % 60)}m`;
}

function reminderList(sortedDoses) {
    if (dataState !== "ready") return [];
    const [next] = upcomingDoses(sortedDoses);
    if (!next) return [];
    return [ {
        icon: "◷",
        tone: "amber-bg",
        title: "Upcoming medication",
        text: `${next.name} is scheduled for ${timeLabel(next.time)}.`
    } ];
}

function emptyHtml(text) {
    return `<p class="muted" style="padding: 16px">${esc(text)}</p>`;
}

function reminderHtml(reminder) {
    return `\n    <div class="reminder">\n      <span class="reminder-icon ${reminder.tone}">${reminder.icon}</span>\n      <div><b>${esc(reminder.title)}</b><p>${esc(reminder.text)}</p></div>\n    </div>`;
}

function renderOverview(sortedDoses) {
    const ready = dataState === "ready";
    const notice = dataState === "error" ? "Database unavailable" : "Loading…";
    const currentDay = manilaWeekday();
    const todayDoses = sortedDoses.filter(dose => dose.dayOfWeek === currentDay);
    const total = todayDoses.length;
    const completed = todayDoses.filter(dose => dose.status === "Completed").length;
    const upcoming = upcomingDoses(todayDoses);
    const next = upcoming[0];
    const dash = "—";
    const now = new Date;
    const manilaParts = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Manila",
        hour: "2-digit",
        hourCycle: "h23"
    }).formatToParts(now);
    const hour = Number(manilaParts.find(part => part.type === "hour").value);
    const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
    const title = $("#greetingTitle");
    title.firstChild.textContent = `${greeting}, ${title.dataset.name} `;
    $("#todayLabel").textContent = now.toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: "Asia/Manila"
    }).toUpperCase();
    let heroTitle = notice;
    let heroDetail = dataState === "error" ? "The schedule could not be read from the database." : "";
    let heroCountdown = "";
    let heroDosage = "";
    let heroNumber = "";
    if (ready && !total) {
        heroTitle = "No medication scheduled";
        heroDetail = "No dose is scheduled for today.";
    } else if (ready && !next) {
        heroTitle = "No more doses today";
        heroDetail = "Nothing else is scheduled for the rest of today.";
    } else if (ready) {
        heroTitle = `Your next dose is<br /><strong>${timeLabel(next.time)}</strong>`;
        heroDetail = `Pocket ${next.compartment} · ${esc(next.name)}`;
        heroCountdown = `◷ In <b id="countdown">${countdownLabel(next)}</b>`;
        heroDosage = `▣ ${esc(next.dosage)} scheduled`;
        heroNumber = String(next.compartment).padStart(2, "0");
    }
    $("#heroTitle").innerHTML = heroTitle;
    $("#heroDetail").innerHTML = heroDetail;
    $("#heroCountdown").innerHTML = heroCountdown;
    $("#heroDosage").innerHTML = heroDosage;
    $("#heroNumber").textContent = heroNumber;
    const compartmentsUsed = new Set(todayDoses.map(dose => dose.compartment)).size;
    $("#statTotal").innerHTML = ready ? `${total} <small>scheduled</small>` : dash;
    $("#statTotalFoot").textContent = ready ? total ? `${compartmentsUsed} pockets in use today` : "No doses scheduled today" : notice;
    $("#statDone").innerHTML = ready ? `${completed} <small>/ ${total}</small>` : dash;
    $("#statDoneFoot").textContent = ready ? total ? `${upcoming.length} upcoming today` : "No doses to track" : notice;
    $("#statDoneBar").style.width = ready && total ? `${Math.round(completed / total * 100)}%` : "0%";
    $("#statDb").textContent = ready ? "Connected" : dataState === "error" ? "Unavailable" : "Checking…";
    $("#lastSync").textContent = lastSyncedAt ? lastSyncedAt.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
    }) : dash;
    const pendingDoses = todayDoses.filter(dose => dose.status !== "Completed");
    $("#dashboardDoses").innerHTML = pendingDoses.length ? pendingDoses.map(doseRowHtml).join("") : emptyHtml(!ready ? notice : total ? "All of today's doses are completed. See them in Dose history." : "No doses are scheduled for today.");
    $("#recentActivity").innerHTML = historyEvents.length ? historyEvents.slice(0, 5).map(event => activityItemHtml(activityFromEvent(event))).join("") : emptyHtml(historyState === "error" ? "Activity could not be loaded." : "No activity recorded yet.");
    const reminders = reminderList(todayDoses);
    $("#remindersCount").textContent = reminders.length;
    $("#careReminders").innerHTML = reminders.length ? reminders.map(reminderHtml).join("") : emptyHtml("No reminders right now.");
    $("#scheduleCount").textContent = ready ? `${doses.length} of 28 pockets scheduled` : dash;
    $("#wheelActiveCount").textContent = `${doses.length} scheduled`;
}

function renderAll() {
    const sortedDoses = sortedByTime();
    renderOverview(sortedDoses);
    $("#scheduleTable").innerHTML = scheduleTableHtml(sortedDoses);
    $("#miniTrayRing").innerHTML = miniTrayHtml();
    $$(".wheel-pocket").forEach(pocket => pocket.remove());
    $("#scheduleWheel").insertAdjacentHTML("beforeend", scheduleWheelHtml());
    $("#scheduleLegend").innerHTML = scheduleLegendHtml();
    $("#compartmentCards").innerHTML = WEEKDAYS.map((_, day) => compartmentDayHtml(day)).join("");
    renderHistory();
}

function go(page) {
    if ($("#page-videos")?.classList.contains("active-page") && page !== "videos") {
        closeDeviceVideoPlayers();
    }
    if ($("#page-settings")?.classList.contains("active-page") && page !== "settings") {
        stopCameraPreview(true);
    }
    $$(".page").forEach(section => {
        section.classList.toggle("active-page", section.id === `page-${page}`);
    });
    if (page === "videos") loadDeviceVideos();
    $$(".nav-link").forEach(link => {
        link.classList.toggle("active", link.dataset.page === page);
    });
    const activeLink = $(`[data-page="${page}"]`);
    $("#crumb").textContent = activeLink ? activeLink.textContent.trim().replace(/\s+/g, " ") : "Overview";
    history.replaceState(null, "", `#${page}`);
    $("#sidebar").classList.remove("open");
    window.scrollTo({
        top: 0,
        behavior: "smooth"
    });
}

$$("[data-page]").forEach(link => {
    link.addEventListener("click", event => {
        event.preventDefault();
        go(link.dataset.page);
    });
});

$$("[data-go]").forEach(element => {
    element.addEventListener("click", () => go(element.dataset.go));
});

$("#mobileMenu").addEventListener("click", () => {
    $("#sidebar").classList.toggle("open");
});

const doseModal = $("#doseModal");

const doseForm = $("#doseForm");

function updateCompartmentAssignment() {
    const compartment = Number(doseForm.elements.compartment.value);
    const day = Math.floor((compartment - 1) / 4);
    const slot = (compartment - 1) % 4 + 1;
    $("#compartmentAssignment").textContent = `${WEEKDAYS[day]} · Dose ${slot}`;
}

function openDoseModal(dose = null, compartment = 1) {
    const form = doseForm;
    const select = form.elements.compartment;
    if (!select.options.length) {
        select.innerHTML = Array.from({
            length: 28
        }, (_, index) => `<option value="${index + 1}">Pocket ${String(index + 1).padStart(2, "0")}</option>`).join("");
    }
    form.reset();
    form.elements.id.value = dose?.id || "";
    form.elements.name.value = dose?.name || "";
    form.elements.compartment.value = dose?.compartment || compartment;
    form.elements.time.value = dose?.time || "08:00";
    form.elements.dosage.value = dose?.dosage || "";
    $("#doseModalTitle").textContent = dose ? "Edit medication schedule" : "Add medication schedule";
    $("#doseModalDescription").textContent = dose ? "Update the medication assigned to this weekly pocket." : "Assign a dose to one of the 28 weekly pockets.";
    $("#clearSchedule").hidden = !dose;
    updateCompartmentAssignment();
    doseModal.classList.add("show");
}

function closeDoseModal() {
    doseModal.classList.remove("show");
}

$("#addDose").addEventListener("click", () => openDoseModal());

$("#clearSchedule").addEventListener("click", () => {
    const id = doseForm.elements.id.value;
    if (!id || !window.confirm("Clear the medication schedule for this pocket?")) return;
    clearScheduleOnServer(id).then(() => loadScheduleFromServer()).then(ok => toast(ok ? "Pocket schedule cleared." : "Cleared, but the list could not be reloaded.")).catch(error => toast(error.message));
    closeDoseModal();
});

$("#doseForm").elements.compartment.addEventListener("change", updateCompartmentAssignment);

$$("[data-close]").forEach(button => button.addEventListener("click", closeDoseModal));

doseModal.addEventListener("click", event => {
    if (event.target.id === "doseModal") closeDoseModal();
});

$("#doseForm").addEventListener("submit", event => {
    event.preventDefault();
    const form = new FormData(event.target);
    const dose = {
        id: form.get("id") || null,
        compartment: Number(form.get("compartment")),
        name: form.get("name"),
        dosage: form.get("dosage"),
        time: form.get("time")
    };
    saveScheduleToServer(dose).then(() => loadScheduleFromServer()).then(ok => toast(ok ? "Medication schedule saved to the database." : "Saved, but the list could not be reloaded.")).catch(error => toast(error.message));
    closeDoseModal();
    event.target.reset();
});

document.addEventListener("click", event => {
    const pocketButton = event.target.closest("[data-pocket]");
    if (pocketButton) {
        const compartment = Number(pocketButton.dataset.pocket);
        const dose = doses.find(item => Number(item.compartment) === compartment);
        openDoseModal(dose || null, compartment);
        return;
    }
    const editScheduleButton = event.target.closest("[data-edit-schedule]");
    if (editScheduleButton) {
        const dose = doses.find(item => String(item.id) === editScheduleButton.dataset.editSchedule);
        if (dose) openDoseModal(dose);
        return;
    }
    const clearScheduleButton = event.target.closest("[data-clear-schedule]");
    if (clearScheduleButton) {
        const id = clearScheduleButton.dataset.clearSchedule;
        if (!window.confirm("Clear the medication schedule for this pocket?")) return;
        clearScheduleOnServer(id).then(() => loadScheduleFromServer()).then(ok => toast(ok ? "Pocket schedule cleared." : "Cleared, but the list could not be reloaded.")).catch(error => toast(error.message));
        return;
    }
    const completeButton = event.target.closest("[data-edit]");
    if (completeButton) {
        const dose = doses.find(item => item.id == completeButton.dataset.edit);
        if (dose) {
            markCompleteOnServer(dose).then(() => loadScheduleFromServer()).then(ok => toast(ok ? "Dose marked complete and saved to the database." : "Saved, but the list could not be reloaded.")).catch(error => toast(error.message));
        }
    }
    if (event.target.closest("[data-unlock]")) {
        toast("Safety interlock: physical unlocking is not enabled in this release. Use the physical device's validated controls.");
    }
});

$("#historyFilter").addEventListener("change", applyHistoryFilter);

$("#exportHistory").addEventListener("click", () => {
    if (!historyEvents.length) {
        toast("There is no dose history to export yet.");
        return;
    }
    const header = [ "Date", "Time", "Medication", "Pocket", "Event", "Source" ];
    const rows = historyEvents.map(event => [ event.date, event.time, event.medication_name || "", event.compartment, eventLabel(event), event.source ]);
    const csv = [ header, ...rows ].map(row => row.map(cell => '"' + String(cell).replaceAll('"', '""') + '"').join(",")).join("\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([ csv ], {
        type: "text/csv"
    }));
    link.download = "meditube-dose-history.csv";
    link.click();
    URL.revokeObjectURL(link.href);
});

let mediaRecorder = null;

let recordedChunks = [];

let recordTicker = null;

let recordStartedAt = 0;

const recordingList = $("#recordingList");

const recordButton = document.createElement("button");

recordButton.type = "button";

recordButton.className = "btn btn-secondary";

recordButton.textContent = "● Start recording";

recordButton.hidden = true;

$("#stopCamera").after(recordButton);

function recorderMimeType() {
    const options = [ "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4" ];
    return options.find(type => window.MediaRecorder && MediaRecorder.isTypeSupported(type)) || "";
}

function downloadBlob(blob, filename) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1e3);
}

function formatBytes(bytes) {
    return bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function recordingHtml(item) {
    return `\n    <div class="recording" data-file="${esc(item.file)}" style="cursor:pointer">\n      <div class="record-thumb thumb-one">▷</div>\n      <div>\n        <b>${esc(item.time)}</b>\n        <small>${esc(item.file)} · ${formatBytes(item.size)}</small>\n      </div>\n      <span class="video-state">Saved</span>\n      <button type="button" class="table-action" data-delete="${esc(item.file)}" title="Delete this recording">🗑 Delete</button>\n    </div>`;
}

async function deleteRecording(file) {
    if (!confirm(`Delete ${file}? This cannot be undone.`)) return;
    try {
        const {error: error} = await db.storage.from("recordings").remove([ file ]);
        if (error) throw error;
        await db.rpc("log_audit", {
            p_action: "recording_deleted",
            p_entity_type: "recording",
            p_entity_id: file
        });
        toast("Recording deleted.");
    } catch (error) {
        toast(error.message || "Unable to delete recording");
    }
    loadRecordings();
}

async function loadRecordings() {
    const badge = $("#videoCount");
    try {
        const {data: data, error: error} = await db.storage.from("recordings").list("", {
            limit: 100,
            sortBy: {
                column: "created_at",
                order: "desc"
            }
        });
        if (error) throw error;
        const recordings = (data || []).filter(item => item.name && !item.name.startsWith(".")).map(item => ({
            file: item.name,
            size: item.metadata?.size || 0,
            time: item.created_at ? new Date(item.created_at).toLocaleString([], {
                month: "short",
                day: "numeric",
                year: "numeric",
                hour: "numeric",
                minute: "2-digit"
            }) : ""
        }));
        recordingList.innerHTML = recordings.length ? recordings.map(recordingHtml).join("") : '<div class="empty-video">No recordings yet. Start the camera preview, then press Start recording.</div>';
        badge.textContent = recordings.length;
        badge.hidden = recordings.length === 0;
    } catch (error) {
        recordingList.innerHTML = '<div class="empty-video">Could not load recordings.</div>';
        badge.hidden = true;
    }
}

function deviceVideoHtml(video) {
    const eventId = String(video.event_id);
    const time = video.created_at ? new Date(video.created_at).toLocaleString([], {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit"
    }) : "Date unavailable";
    return `\n    <div class="recording device-recording" data-device-event="${esc(eventId)}">\n      <div class="record-thumb thumb-one">▷</div>\n      <div>\n        <b>Dose clip ${esc(eventId)}</b>\n        <small>${esc(time)} · ${formatBytes(Number(video.byte_length) || 0)} · expires ${esc(new Date(video.expires_at).toLocaleDateString())}</small>\n      </div>\n      <button type="button" class="btn btn-secondary" data-play-dose-video>Play clip</button>\n    </div>`;
}

async function loadDeviceVideos() {
    const panel = $("#deviceVideoPanel");
    if (!panel) return;
    panel.hidden = currentProfile?.role !== "admin";
    if (panel.hidden) return;
    const list = $("#deviceVideoList");
    try {
        const {data: data, error: error} = await db.functions.invoke("device-videos", {
            body: {
                action: "list"
            }
        });
        if (error) throw error;
        const videos = Array.isArray(data?.videos) ? data.videos : [];
        list.innerHTML = videos.length ? videos.map(deviceVideoHtml).join("") : '<div class="empty-video">No uploaded dose clips yet. The dispenser needs an SD card and Wi-Fi to upload clips.</div>';
    } catch (error) {
        list.textContent = error?.message || "Could not load dispenser clips.";
    }
}

function extractAviMjpegFrames(buffer) {
    const view = new DataView(buffer);
    const fourcc = offset => String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
    if (view.byteLength < 12 || fourcc(0) !== "RIFF" || fourcc(8) !== "AVI ") {
        throw new Error("This file is not a supported AVI clip.");
    }
    let position = 12;
    let moviStart = -1;
    let moviEnd = -1;
    while (position + 12 <= view.byteLength) {
        const size = view.getUint32(position + 4, true);
        const dataStart = position + 8;
        const chunkEnd = dataStart + size;
        if (chunkEnd > view.byteLength) throw new Error("The AVI clip is incomplete.");
        if (fourcc(position) === "LIST" && size >= 4 && fourcc(dataStart) === "movi") {
            moviStart = dataStart + 4;
            moviEnd = chunkEnd;
            break;
        }
        position = chunkEnd + (size & 1);
    }
    if (moviStart < 0) throw new Error("The AVI clip has no video frames.");
    const frames = [];
    position = moviStart;
    while (position + 8 <= moviEnd) {
        const size = view.getUint32(position + 4, true);
        const dataStart = position + 8;
        const chunkEnd = dataStart + size;
        if (chunkEnd > moviEnd) throw new Error("The AVI clip has a damaged frame.");
        if (fourcc(position) === "00dc" && size >= 4 && view.getUint8(dataStart) === 255 && view.getUint8(dataStart + 1) === 216 && view.getUint8(chunkEnd - 2) === 255 && view.getUint8(chunkEnd - 1) === 217) {
            frames.push(new Uint8Array(buffer, dataStart, size));
            if (frames.length > 400) throw new Error("The AVI clip has too many frames.");
        }
        position = chunkEnd + (size & 1);
    }
    if (frames.length === 0) throw new Error("The AVI clip has no readable JPEG frames.");
    return frames;
}

function closeDeviceVideoPlayers() {
    document.querySelectorAll(".device-video-player").forEach(player => {
        player.cleanup?.();
        player.remove();
    });
}

async function createDeviceVideoPlayer(eventId) {
    const {data: data, error: error} = await db.functions.invoke("device-videos", {
        body: {
            action: "play",
            event_id: eventId
        }
    });
    if (error) throw error;
    if (!data?.video_url) throw new Error("The video link could not be created.");
    const response = await fetch(data.video_url);
    if (!response.ok) throw new Error("The private video could not be downloaded.");
    const frames = extractAviMjpegFrames(await response.arrayBuffer());
    const urls = frames.map(frame => URL.createObjectURL(new Blob([ frame ], {
        type: "image/jpeg"
    })));
    const player = document.createElement("div");
    player.className = "device-video-player";
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 240;
    canvas.setAttribute("aria-label", "Post-dose dispenser clip");
    const controls = document.createElement("div");
    controls.className = "device-video-controls";
    const playButton = document.createElement("button");
    playButton.type = "button";
    playButton.className = "btn btn-secondary";
    playButton.textContent = "Play";
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "btn btn-secondary";
    closeButton.textContent = "Close clip";
    const progress = document.createElement("span");
    progress.textContent = `0 / ${frames.length} frames`;
    controls.append(playButton, closeButton, progress);
    player.append(canvas, controls);
    const context = canvas.getContext("2d");
    if (!context) {
        urls.forEach(url => URL.revokeObjectURL(url));
        throw new Error("Video playback is unavailable in this browser.");
    }
    const image = new Image;
    let frameIndex = 0;
    let timer = 0;
    let playing = false;
    const stop = () => {
        playing = false;
        window.clearTimeout(timer);
        playButton.textContent = "Play";
    };
    const showNextFrame = () => {
        if (!playing) return;
        if (frameIndex >= urls.length) {
            stop();
            return;
        }
        image.src = urls[frameIndex];
    };
    image.onload = () => {
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        frameIndex += 1;
        progress.textContent = `${frameIndex} / ${frames.length} frames`;
        if (playing) timer = window.setTimeout(showNextFrame, 100);
    };
    playButton.addEventListener("click", () => {
        if (playing) {
            stop();
            return;
        }
        if (frameIndex >= urls.length) frameIndex = 0;
        playing = true;
        playButton.textContent = "Pause";
        showNextFrame();
    });
    closeButton.addEventListener("click", () => {
        player.cleanup();
        player.remove();
    });
    player.cleanup = () => {
        stop();
        image.onload = null;
        image.src = "";
        urls.forEach(url => URL.revokeObjectURL(url));
    };
    return player;
}

$("#deviceVideoList").addEventListener("click", async event => {
    const button = event.target.closest("[data-play-dose-video]");
    const row = button?.closest("[data-device-event]");
    if (!row) return;
    const openPlayer = row.nextElementSibling;
    if (openPlayer?.classList.contains("device-video-player")) {
        closeDeviceVideoPlayers();
        return;
    }
    closeDeviceVideoPlayers();
    const loading = document.createElement("p");
    loading.className = "empty-video";
    loading.textContent = "Loading private clip…";
    row.after(loading);
    try {
        const player = await createDeviceVideoPlayer(row.dataset.deviceEvent);
        loading.replaceWith(player);
    } catch (error) {
        loading.textContent = error?.message || "Could not open this clip.";
    }
});

recordingList.addEventListener("click", async event => {
    const deleteButton = event.target.closest("[data-delete]");
    if (deleteButton) {
        event.stopPropagation();
        deleteRecording(deleteButton.dataset.delete);
        return;
    }
    const row = event.target.closest("[data-file]");
    if (!row) return;
    const open = row.nextElementSibling;
    recordingList.querySelectorAll(".inline-player").forEach(player => player.remove());
    if (open?.classList.contains("inline-player")) return;
    const {data: data, error: error} = await db.storage.from("recordings").createSignedUrl(row.dataset.file, 3600);
    if (error || !data?.signedUrl) {
        toast("Could not open this recording.");
        return;
    }
    const video = document.createElement("video");
    video.className = "inline-player";
    video.src = data.signedUrl;
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.style.cssText = "width:100%;border-radius:12px;margin:8px 0";
    row.after(video);
});

async function saveRecording(blob) {
    if (!blob.size) {
        toast("The recording was empty, so nothing was saved.");
        return;
    }
    const baseType = blob.type.split(";")[0] || "video/webm";
    const ext = baseType === "video/mp4" ? "mp4" : "webm";
    const stamp = (new Date).toISOString().replace(/[:.]/g, "-");
    const name = `rec_${stamp}.${ext}`;
    if (blob.size > 45 * 1024 * 1024) {
        downloadBlob(blob, `meditube-${stamp}.${ext}`);
        toast("Recording is too large for the demo storage bucket. Saved to your downloads instead.");
        return;
    }
    toast("Saving recording…");
    try {
        const {error: error} = await db.storage.from("recordings").upload(name, blob, {
            contentType: baseType,
            upsert: false
        });
        if (error) throw error;
        await db.rpc("log_audit", {
            p_action: "recording_saved",
            p_entity_type: "recording",
            p_entity_id: name,
            p_details: {
                bytes: blob.size
            }
        });
        toast(`Recording saved: ${name}`);
        loadRecordings();
    } catch (error) {
        downloadBlob(blob, `meditube-${stamp}.${ext}`);
        toast(`${error.message || "Upload failed"}. Saved to your downloads instead.`);
    }
}

function startRecording(stream) {
    if (!window.MediaRecorder) {
        toast("Recording is not supported in this browser.");
        return;
    }
    const mimeType = recorderMimeType();
    recordedChunks = [];
    mediaRecorder = new MediaRecorder(stream, mimeType ? {
        mimeType: mimeType
    } : undefined);
    mediaRecorder.ondataavailable = event => {
        if (event.data.size > 0) recordedChunks.push(event.data);
    };
    mediaRecorder.onstop = () => {
        const blob = new Blob(recordedChunks, {
            type: mediaRecorder?.mimeType || mimeType || "video/webm"
        });
        recordedChunks = [];
        mediaRecorder = null;
        clearInterval(recordTicker);
        recordButton.textContent = "● Start recording";
        saveRecording(blob);
    };
    mediaRecorder.start(1e3);
    recordStartedAt = Date.now();
    recordTicker = setInterval(() => {
        const seconds = Math.floor((Date.now() - recordStartedAt) / 1e3);
        const clock = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
        recordButton.textContent = `■ Stop & save (${clock})`;
    }, 500);
    recordButton.textContent = "■ Stop & save (00:00)";
    toast("Recording started.");
}

function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
}

recordButton.addEventListener("click", () => {
    const video = $("#localVideo");
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
        stopRecording();
    } else if (video.srcObject) {
        startRecording(video.srcObject);
    }
});

$("#recordDemo").addEventListener("click", async () => {
    const video = $("#localVideo");
    if (!navigator.mediaDevices?.getUserMedia) {
        toast("Camera preview is not supported in this browser.");
        return;
    }
    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false
        });
        video.srcObject = stream;
        video.hidden = false;
        recordButton.hidden = false;
        $(".camera-view").style.display = "none";
        $("#cameraStatus").textContent = "Local browser camera preview is active. This is not the device camera.";
        toast("Camera preview started.");
    } catch (error) {
        toast("Camera permission was denied or no camera was found.");
    }
});

$("#stopCamera").addEventListener("click", () => {
    const video = $("#localVideo");
    stopRecording();
    if (video.srcObject) {
        video.srcObject.getTracks().forEach(track => track.stop());
        video.srcObject = null;
    }
    video.hidden = true;
    recordButton.hidden = true;
    $(".camera-view").style.display = "grid";
    $("#cameraStatus").textContent = "Browser camera preview is off.";
});

window.addEventListener("beforeunload", event => {
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
        event.preventDefault();
        event.returnValue = "";
    }
});

$("#refreshDevice").addEventListener("click", async () => {
    const [scheduleOk, deviceOk] = await Promise.all([ loadScheduleFromServer(), loadDeviceStatus() ]);
    if (!scheduleOk || !deviceOk) {
        toast("Could not reach the database.");
    } else if (!device?.has_data) {
        toast("Refreshed. The ESP32 has not sent any data yet.");
    } else {
        toast(device.online ? "Device status refreshed." : "Refreshed. The device is offline.");
    }
});

$$("[data-copy]").forEach(button => {
    button.addEventListener("click", () => {
        navigator.clipboard?.writeText($("#" + button.dataset.copy).textContent).then(() => toast("Copied to clipboard.")).catch(() => toast("Copy unavailable in this browser."));
    });
});

$$("[data-copy-text]").forEach(button => {
    button.addEventListener("click", () => {
        navigator.clipboard?.writeText(button.dataset.copyText).then(() => toast("Copied to clipboard."));
    });
});

$("#notificationBtn").addEventListener("click", () => {
    const currentDay = manilaWeekday();
    const count = reminderList(sortedByTime().filter(dose => dose.dayOfWeek === currentDay)).length;
    toast(count ? `You have ${count} care reminder${count === 1 ? "" : "s"}.` : "No care reminders right now.");
});

$("#inviteCaregiver").addEventListener("click", () => {
    toast("Caregiver invitation is a UI placeholder in this application.");
});

const startPage = location.hash.replace("#", "");

if (startPage && $(`#page-${startPage}`)) go(startPage);

const supabaseUrl = String(window.meditube?.config?.SUPABASE_URL || "").replace(/\/$/, "");

const deviceFunctionUrl = window.meditube?.config?.DEVICE_FUNCTION_URL || (supabaseUrl ? `${supabaseUrl}/functions/v1/device` : "Not configured");

$("#apiUrl").textContent = deviceFunctionUrl;

async function startApp() {
    const auth = await (window.meditube?.requireAuth());
    if (!auth) return;
    currentProfile = auth.profile;
    window.meditube.applyUser(auth.session.user, auth.profile);
    window.meditube.wireLogout();
    renderAll();
    renderDevice();
    await Promise.all([ loadScheduleFromServer(), loadRecordings(), loadDeviceVideos(), loadDeviceStatus(), loadFirmwareAdmin(), loadDeviceControl(), loadCameraPreview() ]);
    setInterval(loadDeviceStatus, 15e3);
    setInterval(loadFirmwareAdmin, 3e4);
    setInterval(loadDeviceControl, 15e3);
    setInterval(loadCameraPreview, 2e3);
    setInterval(() => {
        if ($("#page-videos").classList.contains("active-page")) loadDeviceVideos();
    }, 3e4);
    setInterval(() => renderOverview(sortedByTime()), 3e4);
}

$("#firmwareReleaseForm")?.addEventListener("submit", publishFirmwareRelease);

$("#installFirmwareButton")?.addEventListener("click", requestFirmwareInstall);

$("#cancelFirmwareButton")?.addEventListener("click", cancelFirmwareInstall);

$("#setDeviceRtcButton")?.addEventListener("click", setDeviceRtc);

$("#requestOwnerFaceButton")?.addEventListener("click", requestOwnerFaceEnrollment);

$("#cancelDeviceControlButton")?.addEventListener("click", cancelDeviceControl);

$("#startCameraPreviewButton")?.addEventListener("click", startCameraPreview);

$("#stopCameraPreviewButton")?.addEventListener("click", () => stopCameraPreview());

window.addEventListener("pagehide", stopCameraPreviewOnExit);

window.addEventListener("pagehide", closeDeviceVideoPlayers);

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
        stopCameraPreview(true);
        closeDeviceVideoPlayers();
    }
});

startApp();