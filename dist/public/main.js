'use strict'

{
    const { useState, useEffect, useRef } = HFS.React
    const h = HFS.h

    const WS_PORT = 8123
    const myId = Date.now() + '-' + Math.random().toString(36).slice(2)
    
    const PLAYLIST_REFRESH_INTERVAL = 30000  // 从10秒改为30秒，降低资源消耗
    const SYNC_POLL_INTERVAL = 1000
    const CAST_QUEUE_DISPLAY_MAX = 50
    const CACHE_PANEL_SHOW = 'music_panelShow'
    const PROGRESS_SEEK_COOLDOWN_MS = 1500

    function loadPanelShow() {
        try {
            if (localStorage.getItem(CACHE_PANEL_SHOW) !== '1') return false
            // 若上一次 Notes 也是展開（舊版可能同時 true），優先保留 Notes，避免兩個一起開。
            if (localStorage.getItem('notes_panelShow') === '1') return false
            return true
        } catch (e) {
            return false
        }
    }

    function savePanelShow(show) {
        try {
            localStorage.setItem(CACHE_PANEL_SHOW, show ? '1' : '0')
        } catch (e) {}
    }

    // ===== 面板尺寸：橫屏拖寬 / 竪屏拖高（參考 Notes 插件）=====
    // 橫屏：右側面板，拖左緣改變寬度（px 固定，不隨視窗比例縮放）
    // 竪屏/窄屏：底部面板，拖上緣改變高度（px 固定）
    const PANEL_WIDTH_KEY = 'music-panel-width'
    const PANEL_HEIGHT_KEY = 'music-panel-height'
    const DEFAULT_PANEL_WIDTH = 420
    const MIN_PANEL_WIDTH = 300
    const MAX_PANEL_WIDTH_RATIO = 0.55
    const MIN_PANEL_HEIGHT = 220
    const COMPACT_MAX_WIDTH = 768

    function isPanelCompact() {
        return (window.innerWidth || 0) <= COMPACT_MAX_WIDTH
    }

    function getPanelWidthMax(vw) {
        if (!vw || vw <= 0) return Infinity
        return Math.max(MIN_PANEL_WIDTH, Math.round(vw * MAX_PANEL_WIDTH_RATIO))
    }

    function clampPanelWidth(val, vw) {
        if (!isFinite(val)) val = DEFAULT_PANEL_WIDTH
        vw = vw || window.innerWidth
        return Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(getPanelWidthMax(vw), val)))
    }

    function loadPanelWidth() {
        try {
            const raw = localStorage.getItem(PANEL_WIDTH_KEY)
            const v = parseFloat(raw)
            if (raw !== null && isFinite(v) && v > 0) return clampPanelWidth(v)
        } catch (e) {}
        return clampPanelWidth(DEFAULT_PANEL_WIDTH)
    }

    function savePanelWidth(val) {
        try { localStorage.setItem(PANEL_WIDTH_KEY, String(clampPanelWidth(val))) } catch (e) {}
    }

    function clampPanelHeight(val, vh) {
        vh = vh || window.innerHeight
        if (!vh || vh <= 0) vh = 800
        if (!isFinite(val)) val = vh
        const min = Math.min(MIN_PANEL_HEIGHT, vh)
        return Math.round(Math.max(min, Math.min(vh, val)))
    }

    function loadPanelHeight() {
        try {
            const raw = localStorage.getItem(PANEL_HEIGHT_KEY)
            const v = parseFloat(raw)
            if (raw !== null && isFinite(v) && v > 0) return v
        } catch (e) {}
        return null
    }

    function savePanelHeight(val) {
        try { localStorage.setItem(PANEL_HEIGHT_KEY, String(clampPanelHeight(val))) } catch (e) {}
    }

    // 只做「不超出視窗」的顯示保護，不回寫已儲存的 px 尺寸：
    // 視窗變窄時面板暫時收斂，視窗還原後尺寸回到使用者設定的值。
    function applyPanelSizes() {
        try {
            document.body.style.setProperty('--music-panel-width', clampPanelWidth(loadPanelWidth(), window.innerWidth) + 'px')
            const h = loadPanelHeight()
            if (h !== null) {
                document.body.style.setProperty('--music-panel-height', clampPanelHeight(h, window.innerHeight) + 'px')
            }
        } catch (e) {}
    }

    // 竪屏/窄屏時面板是全屏 sheet，必須壓過頁面上固定定位的把手（Tree-nav 9999）；
    // 橫屏維持原本層級，避免蓋住檔案預覽等對話框。
    function getOverlayZIndex() {
        return isPanelCompact() ? 100000 : 10
    }

    let ws = null
    let isConnecting = false
    let isManualClose = false
    let reconnectTimeoutId = null
    let keepAlive = false
    const MUSIC_PLAYER_STATE_KEY = 'music-player-playing'
    let globalRenderCallback = null
    let isAudioOwner = false
    let tabId = ''
    let tabChannel = null
    let tabHeartbeatTimer = null
    let tabOwnerCheckTimer = null
    const TAB_LOCK_KEY = 'music-broadcast-audio-owner-v1'
    const TAB_LOCK_STALE_MS = 120000
    let stationToPageLatency = 0
    let castSourceToStationLatency = 0
    let playbackLagMs = 0
    let totalLatency = 0
    let statusRttMs = 0
    let lastStatusElapsed = 0
    let lastStatusAt = 0

    // NTP 时间同步
    let ntpTimeOffset = 0
    let ntpSyncDelay = 10
    let lastNtpSyncTime = 0
    const NTP_SYNC_INTERVAL = 10000
    const NTP_SAMPLES = 5
    const NTP_BEST_COUNT = 3
    let ntpDriftRate = 0
    let lastNtpDriftTime = 0
    let ntpLastOffset = 0
    let ntpLastUpdateTime = 0

    // ===== 听感时差 =====
    let perceivedLatency = 0
    let perceivedLatencyHistory = []
    const LATENCY_HISTORY_MAX = 5
    const CORRECTION_FACTOR = 0.1
    let hasValidLatencyData = false
    let isFirstMeasurement = true

    // 广播状态
    let isBroadcasting = false
    let currentTrack = null
    let currentIndex = -1
    let playlist = []
    let totalDuration = 0
    let lastPlaylistUpdate = 0
    let isInitialized = false
    let musicFolderLocal = ''

    // 顺序播放同步
    let sqEnabled = false
    let sqPlaybackStartTime = 0
    let sqTotalDuration = 0
    let sqSyncDelay = 20

    // 音频控制
    let audioElement = null
    let isPlaying = false
    let audioLoadAttempts = 0
    let isAudioLoaded = false
    let audioReadyCleanup = null
    let audioUnlockArmed = false
    let isUnlockingAudio = false
    let audioUnlockToken = 0
    let silentAudioUri = ''
    let serverBaseUrl = ''
    let isScheduledPlay = false
    let pendingSyncPlay = null
    let trackSwitchTimer = null
    let isUserDisconnect = false
    let isAudioPlayCalled = false
    let isWaitingForNext = false
    let pollTimer = null
    let isPollingSync = false
    let playlistRevision = 0
    let castQueueRevision = 0
    let eventRevision = -1
    let statusSeq = -1
    let eventAbort = null
    let eventRunning = false
    let eventConnected = false

    // ===== 切歌去重 / 进度纠偏冷静期 =====
    let lastLoadedTrackId = ''
    let lastLoadedTrackUrl = ''
    let lastLoadStartedAt = 0
    let suppressProgressSeekUntil = 0
    let progressRenderInterval = 250
    let progressFastUntil = 0

    // DLNA 插播狀態
    let isCasting = false
    let castActive = null
    let castPaused = false
    let castIsLive = false
    let castIsProgressive = false
    let lastCastSyncSeekAt = 0
    let lastCastSyncSeekTrack = ''
    let castSeekToken = 0
    let castSeekUntil = 0
    let pendingCastSeek = null
    let castQueue = []

    // UI 状态
    let username = 'Guest'
    let statusMessage = 'Waiting for broadcast...'
    let statusType = 'idle'
    let toastMessage = ''
    let toastTimer = null
    let signalBars = 4
    let renderTick = 0

    // 听感时差显示闪烁控制
    let latencyDisplayTick = 0
    let latencyDisplayInterval = null

    // ===== 状态轮询 =====
    let statusPollTimer = null
    const STATUS_POLL_INTERVAL = 2000  // 从1秒改为2秒，降低资源消耗
    let wsMessageTimestamp = 0
    let pollAttemptCount = 0

    let cachedPlaylist = []
    let playlistLoaded = false
    let isLoadingPlaylist = false
    let refreshTimer = null

    let remainingTime = 0
    let countdownTimer = null

    // ===== 节能模式相关 =====
    let powerModeCheckTimer = null
    let lastActivityTime = Date.now()
    let hiddenStartTime = 0
    let isPageVisible = true
    let broadcastStartTime = 0

    // ========== 工具函数 ==========
    function getServerBase() {
        if (serverBaseUrl) return serverBaseUrl
        const { protocol, hostname, port } = window.location
        serverBaseUrl = protocol + '//' + hostname + (port ? ':' + port : '')
        return serverBaseUrl
    }

    function buildFullUrl(url) {
        if (!url) return ''
        if (url.startsWith('http://') || url.startsWith('https://')) return url
        if (url.startsWith('/')) return url
        return getServerBase() + '/' + url
    }

    function getKeepAlive() {
        try { return localStorage.getItem('music-keep-alive') === 'true' } catch { return false }
    }

    // ===== 同一個瀏覽器多分頁：只允許一個分頁輸出音頻 =====
    function getTabId() {
        if (tabId) return tabId
        try {
            tabId = sessionStorage.getItem('music-broadcast-tab-id') || ''
            if (!tabId) {
                tabId = 'tab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
                sessionStorage.setItem('music-broadcast-tab-id', tabId)
            }
        } catch (e) {
            tabId = 'tab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
        }
        return tabId
    }

    function readTabLock() {
        try {
            const raw = localStorage.getItem(TAB_LOCK_KEY)
            if (!raw) return null
            const value = JSON.parse(raw)
            if (!value || !value.id || !value.ts) return null
            return value
        } catch (e) {
            return null
        }
    }

    function writeTabLock() {
        try {
            localStorage.setItem(TAB_LOCK_KEY, JSON.stringify({ id: getTabId(), ts: Date.now() }))
        } catch (e) {}
    }

    function broadcastTab(message) {
        if (!tabChannel) return
        try { tabChannel.postMessage(message) } catch (e) {}
    }

    function setAudioOwner(value) {
        if (isAudioOwner === value) return
        isAudioOwner = value
        if (value) {
            resumeAudioAsOwner()
        } else {
            stopAudio()
            stopCountdown()
        }
        if (globalRenderCallback) globalRenderCallback()
    }

    function claimAudioOwnership(takeover) {
        getTabId()
        const lock = readTabLock()
        const fresh = !!(lock && Date.now() - Number(lock.ts) < TAB_LOCK_STALE_MS)
        if (!takeover && fresh && lock.id !== getTabId()) {
            setAudioOwner(false)
            return false
        }
        writeTabLock()
        broadcastTab({ type: 'owner', id: getTabId(), ts: Date.now() })
        setAudioOwner(true)
        return true
    }

    function releaseAudioOwnership() {
        if (!isAudioOwner) return
        try {
            const lock = readTabLock()
            if (!lock || lock.id === getTabId()) localStorage.removeItem(TAB_LOCK_KEY)
        } catch (e) {}
        broadcastTab({ type: 'release', id: getTabId(), ts: Date.now() })
        isAudioOwner = false
        stopAudio()
        stopCountdown()
        if (globalRenderCallback) globalRenderCallback()
    }

    function resumeAudioAsOwner() {
        if (!keepAlive || !isAudioOwner || !isBroadcasting || !currentTrack || !currentTrack.url) return
        if (audioElement && !audioElement.paused && !audioElement.ended && audioElement.readyState >= 2) return
        let target = lastStatusElapsed || 0
        if (lastStatusAt) target += Math.max(0, (Date.now() - lastStatusAt) / 1000)
        if (castActive && typeof castActive.elapsed === 'number') {
            target = castActive.elapsed + Math.max(0, (Date.now() - lastStatusAt) / 1000)
        }
        const duration = currentTrack.duration || totalDuration || 180
        target = Math.min(Math.max(target, 0), Math.max(0, duration - 0.5))
        playAudioWithSync(currentTrack.url, target, duration, currentTrack.name)
    }

    function alignExistingAudioToBroadcast() {
        if (!audioElement || !audioElement.src || audioElement.src.indexOf('data:audio') === 0) return
        if (!isBroadcasting || !currentTrack) return
        if (!lastStatusAt && !lastStatusElapsed) return
        let target = lastStatusElapsed || 0
        if (lastStatusAt) target += Math.max(0, (Date.now() - lastStatusAt) / 1000)
        if (castActive && typeof castActive.elapsed === 'number') {
            target = castActive.elapsed + Math.max(0, (Date.now() - lastStatusAt) / 1000)
        }
        const duration = currentTrack.duration || totalDuration || 180
        target = Math.min(Math.max(target, 0), Math.max(0, duration - 0.5))
        if (audioElement.duration > 0 && isFinite(audioElement.duration)) {
            target = Math.min(target, audioElement.duration - 0.5)
        }
        try {
            if (Math.abs((audioElement.currentTime || 0) - target) > 0.75) {
                audioElement.currentTime = target
            }
        } catch (e) {}
    }

    function checkTabOwnership() {
        if (!keepAlive) return
        const lock = readTabLock()
        const fresh = !!(lock && Date.now() - Number(lock.ts) < TAB_LOCK_STALE_MS)
        if (!isAudioOwner && (!fresh || (lock && lock.id === getTabId()))) {
            claimAudioOwnership(false)
        } else if (isAudioOwner && fresh && lock.id !== getTabId()) {
            // 另一個分頁剛取得所有權；本頁停止輸出，避免雙重傳輸。
            setAudioOwner(false)
        }
    }

    function initTabCoordination() {
        getTabId()
        try {
            if (window.BroadcastChannel) {
                tabChannel = new BroadcastChannel('music-broadcast-tabs')
                tabChannel.onmessage = function(ev) {
                    const msg = ev.data || {}
                    if (msg.type === 'owner' && msg.id !== getTabId()) {
                        const lock = readTabLock()
                        if (!lock || lock.id !== getTabId()) setAudioOwner(false)
                    } else if (msg.type === 'release' && !isAudioOwner) {
                        checkTabOwnership()
                    } else if (msg.type === 'state' && !isAudioOwner) {
                        if (globalRenderCallback) globalRenderCallback()
                    }
                }
            }
        } catch (e) { tabChannel = null }
        if (tabHeartbeatTimer) clearInterval(tabHeartbeatTimer)
        tabHeartbeatTimer = setInterval(function() {
            if (!keepAlive || !isAudioOwner) return
            writeTabLock()
            broadcastTab({ type: 'owner', id: getTabId(), ts: Date.now() })
        }, 1500)
        if (tabOwnerCheckTimer) clearInterval(tabOwnerCheckTimer)
        tabOwnerCheckTimer = setInterval(checkTabOwnership, 2000)
        if (keepAlive) claimAudioOwnership(false)
        else setAudioOwner(false)
        window.addEventListener('pagehide', releaseAudioOwnership)
        window.addEventListener('beforeunload', releaseAudioOwnership)
        window.addEventListener('pageshow', checkTabOwnership)
    }

    function stopTabCoordination() {
        if (tabHeartbeatTimer) clearInterval(tabHeartbeatTimer)
        if (tabOwnerCheckTimer) clearInterval(tabOwnerCheckTimer)
        tabHeartbeatTimer = null
        tabOwnerCheckTimer = null
        releaseAudioOwnership()
        if (tabChannel) {
            try { tabChannel.close() } catch (e) {}
            tabChannel = null
        }
        window.removeEventListener('pagehide', releaseAudioOwnership)
        window.removeEventListener('beforeunload', releaseAudioOwnership)
        window.removeEventListener('pageshow', checkTabOwnership)
    }

    // ===== 检测设备性能 =====
    function isLowPerfDevice() {
        try {
            const cores = navigator.hardwareConcurrency || 4
            const memory = navigator.deviceMemory || 4
            return cores <= 2 || memory <= 2
        } catch (e) {
            return false
        }
    }

    // ===== Edge 浏览器检测 =====
    function isEdgeBrowser() {
        return navigator.userAgent.indexOf('Edg/') !== -1
    }

    function setKeepAlive(value) {
        keepAlive = value
        try { localStorage.setItem('music-keep-alive', String(value)) } catch {}
        try {
            window.dispatchEvent(new CustomEvent('hfs:musicbroadcast-state', { detail: { online: !!value } }))
        } catch (e) {}
        if (value) {
            claimAudioOwnership(true)
            isUserDisconnect = false
            isManualClose = false
            isInitialized = false
            isAudioLoaded = false
            isAudioPlayCalled = false
            isWaitingForNext = false
            hasValidLatencyData = false
            isFirstMeasurement = true
            perceivedLatencyHistory = []
            perceivedLatency = 0
            signalBars = 4
            pollAttemptCount = 0
            stopAudio()
            connect()
            startPlaylistRefresh()
            startPolling()
            startStatusPoller()
            startPowerModeCheck()
            setupVisibilityDetection()
            setTimeout(() => loadPlaylist(false), 1000)
        } else {
            isUserDisconnect = true
            releaseAudioOwnership()
            disconnectAll()
            stopPlaylistRefresh()
            stopPolling()
            stopStatusPoller()
            stopPowerModeCheck()
            stopAudio()
            stopCountdown()
            updateStatus('Offline', 'offline')
            hasValidLatencyData = false
            isFirstMeasurement = true
            perceivedLatencyHistory = []
            perceivedLatency = 0
            signalBars = 4
        }
        if (globalRenderCallback) globalRenderCallback()
    }

    // Musicplayer 開始播放時，MusicBroadcast 主動離線；兩個插件不會同時出聲。
    function onMusicPlayerActivity() {
        if (!keepAlive) return
        setKeepAlive(false)
    }
    window.addEventListener('hfs:musicplayer-state', function(e) {
        if (e && e.detail && e.detail.playing) onMusicPlayerActivity()
    })
    window.addEventListener('storage', function(e) {
        if (e && e.key === MUSIC_PLAYER_STATE_KEY && e.newValue === '1') onMusicPlayerActivity()
    })

    function getNetworkTime() {
        const now = Date.now()
        if (lastNtpDriftTime > 0) {
            const elapsed = (now - lastNtpDriftTime) / 1000
            return now + ntpTimeOffset + (ntpDriftRate * elapsed)
        }
        return now + ntpTimeOffset
    }

    // ===== 记录听感时差 =====
    function applyStatusLatency(data, rtt) {
        if (!data) return
        statusRttMs = Math.max(0, Number(rtt) || 0)
        lastStatusElapsed = Number(data.elapsed) || 0
        lastStatusAt = Date.now()
        const cast = (data.cast && (data.cast.active || data.cast.preparing)) ? data.cast : null
        castSourceToStationLatency = cast && cast.prepareMs != null ? Math.max(0, Number(cast.prepareMs) || 0) : 0
        let lagMs = 0
        if (isBroadcasting && isPlaying && audioElement) {
            lagMs = Math.max(0, (lastStatusElapsed - (audioElement.currentTime || 0)) * 1000)
            if (lagMs > 5000) lagMs = 5000
        }
        playbackLagMs = lagMs
        stationToPageLatency = Math.max(0, statusRttMs / 2)
        totalLatency = stationToPageLatency + (cast ? castSourceToStationLatency : 0)
        // 用 status 的 serverTime 與 RTT 校正頁面時鐘；WS NTP 失效時仍能維持同步。
        const serverTime = Number(data.serverTime) || 0
        if (serverTime > 0 && statusRttMs > 0) {
            const estimatedOffset = serverTime + statusRttMs / 2 - Date.now()
            if (Math.abs(estimatedOffset) < 60000) {
                if (!ntpTimeOffset) ntpTimeOffset = estimatedOffset
                else ntpTimeOffset = ntpTimeOffset * 0.85 + estimatedOffset * 0.15
            }
        }
        if (!hasValidLatencyData && stationToPageLatency > 0) {
            perceivedLatency = Math.round(stationToPageLatency)
            hasValidLatencyData = true
            isFirstMeasurement = false
        }
    }


    function recordPerceivedLatency(latencyMs) {
        if (latencyMs < 50 || latencyMs > 800) return
        if (!isFinite(latencyMs)) return
        
        var corrected = latencyMs * CORRECTION_FACTOR
        if (corrected < 1) corrected = 1
        if (corrected > 120) corrected = 120
        
        perceivedLatencyHistory.push(corrected)
        if (perceivedLatencyHistory.length > LATENCY_HISTORY_MAX) {
            perceivedLatencyHistory.shift()
        }
        
        const sorted = [...perceivedLatencyHistory].sort((a, b) => a - b)
        const mid = Math.floor(sorted.length / 2)
        const median = sorted.length % 2 === 0 
            ? (sorted[mid - 1] + sorted[mid]) / 2 
            : sorted[mid]
        
        perceivedLatency = Math.round(median)
        hasValidLatencyData = true
        isFirstMeasurement = false
        
        if (perceivedLatency < 10) {
            signalBars = 4
        } else if (perceivedLatency < 50) {
            signalBars = 4
        } else if (perceivedLatency < 80) {
            signalBars = 3
        } else if (perceivedLatency < 100) {
            signalBars = 2
        } else if (perceivedLatency < 150) {
            signalBars = 1
        } else {
            signalBars = 0
        }
        
        if (globalRenderCallback) globalRenderCallback()
    }

    // ===== 页面可见性检测 =====
    function setupVisibilityDetection() {
        document.removeEventListener('visibilitychange', onVisibilityChange)
        document.addEventListener('visibilitychange', onVisibilityChange)
    }

    function onVisibilityChange() {
        if (document.hidden) {
            isPageVisible = false
            hiddenStartTime = Date.now()
        } else {
            isPageVisible = true
            const hiddenDuration = Date.now() - hiddenStartTime
            if (hiddenDuration > 5000) {
                // 从后台恢复时，强制重新同步
                setTimeout(function() {
                    if (keepAlive && ws && ws.readyState === 1) {
                        ws.send(JSON.stringify({ type: 'syncRequest' }))
                    }
                    checkAudioHealth()
                }, 1000)
            }
            hiddenStartTime = 0
        }
    }

    // ===== 音频健康检查 =====
    function checkAudioHealth() {
        if (!keepAlive || !isBroadcasting) return
        if (Date.now() < castSeekUntil) return
        
        if (audioElement) {
            // 检查音频是否暂停但应该播放
            if (audioElement.paused && isPlaying) {
                alignExistingAudioToBroadcast()
                audioElement.play().catch(function(e) {
                    // 如果恢复失败，重新加载
                    if (currentTrack && currentTrack.url) {
                        const seekPos = audioElement.currentTime || 0
                        stopAudio()
                        setTimeout(function() {
                            playAudioWithSync(
                                currentTrack.url,
                                seekPos,
                                totalDuration,
                                currentTrack.name
                            )
                        }, 500)
                    }
                })
            }
            
            // 检查音频是否卡住（进度停滞超过10秒）
            if (isPlaying && !audioElement.paused && audioElement.duration > 0) {
                const currentTime = audioElement.currentTime || 0
                if (!window._lastCheckTime) {
                    window._lastCheckTime = Date.now()
                    window._lastCheckPosition = currentTime
                } else {
                    const timeDelta = Date.now() - window._lastCheckTime
                    const posDelta = currentTime - window._lastCheckPosition
                    // 如果超过15秒没有进度变化，且音频应该播放
                    if (timeDelta > 15000 && posDelta < 0.1) {
                        // 尝试重新加载
                        if (currentTrack && currentTrack.url) {
                            const seekPos = currentTime
                            stopAudio()
                            setTimeout(function() {
                                playAudioWithSync(
                                    currentTrack.url,
                                    seekPos,
                                    totalDuration,
                                    currentTrack.name
                                )
                            }, 500)
                        }
                    }
                    // 每5秒更新一次检查点
                    if (timeDelta > 5000) {
                        window._lastCheckTime = Date.now()
                        window._lastCheckPosition = currentTime
                    }
                }
            }
        } else if (isBroadcasting && currentTrack && keepAlive) {
            // 应该有音频但不存在
            setTimeout(function() {
                if (!audioElement && isBroadcasting && currentTrack) {
                    const fileUrl = currentTrack.url || ''
                    const elapsed = broadcastStartTime > 0 ? (Date.now() - broadcastStartTime) / 1000 : 0
                    const seekPos = Math.min(elapsed % totalDuration, totalDuration - 0.5)
                    playAudioWithSync(fileUrl, seekPos, totalDuration, currentTrack.name)
                }
            }, 1000)
        }
    }

    // ===== 电源模式检测 =====
    function startPowerModeCheck() {
        stopPowerModeCheck()
        
        // 低配设备或Edge使用更频繁的检查
        const checkInterval = (isLowPerfDevice() || isEdgeBrowser()) ? 10000 : 15000
        
        powerModeCheckTimer = setInterval(function() {
            if (!keepAlive) return
            
            // 检查 WebSocket 状态
            if (!ws || ws.readyState !== 1) {
                isConnecting = false
                connect()
                return
            }
            
            // 检查音频健康
            checkAudioHealth()
            
            // 发送 ping 保持连接活跃
            if (ws && ws.readyState === 1) {
                try {
                    ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }))
                } catch (e) {}
            }
            
            // 如果页面隐藏超过30秒，强制重新同步
            if (!isPageVisible && hiddenStartTime > 0) {
                const hiddenDuration = Date.now() - hiddenStartTime
                if (hiddenDuration > 30000) {
                    if (ws && ws.readyState === 1) {
                        ws.send(JSON.stringify({ type: 'syncRequest' }))
                    }
                    // 重置隐藏计时器，避免频繁触发
                    hiddenStartTime = Date.now()
                }
            }
        }, checkInterval)
    }

    function stopPowerModeCheck() {
        if (powerModeCheckTimer) {
            clearInterval(powerModeCheckTimer)
            powerModeCheckTimer = null
        }
        window._lastCheckTime = null
        window._lastCheckPosition = null
    }

    // ===== 状态轮询 =====
    function startStatusPoller() {
        stopStatusPoller()
        pollStatus()
        statusPollTimer = setInterval(pollStatus, STATUS_POLL_INTERVAL)
    }

    function stopStatusPoller() {
        if (statusPollTimer) {
            clearInterval(statusPollTimer)
            statusPollTimer = null
        }
    }

    async function pollStatus() {
        if (!keepAlive) return
        if (!globalRenderCallback) {
            setTimeout(pollStatus, 200)
            return
        }
        
        pollAttemptCount++
        
        if (Date.now() - wsMessageTimestamp < 1000) {
            if (globalRenderCallback) globalRenderCallback()
            return
        }
        
        try {
            var url = getServerBase() + '/~/api/music/status'
            var statusStartedAt = performance.now()
            var res = await fetch(url, { credentials: 'include', cache: 'no-store' })
            if (!res.ok) return
            var data = await res.json()
            applyStatusLatency(data, performance.now() - statusStartedAt)
            
            if (data.isBroadcasting && data.currentTrack && data.currentTrack.name) {
                if (statusMessage !== data.currentTrack.name) {
                    statusMessage = data.currentTrack.name
                    statusType = 'playing'
                    if (globalRenderCallback) globalRenderCallback()
                }
            } else {
                if (statusType !== 'idle') {
                    statusMessage = 'Waiting for broadcast...'
                    statusType = 'idle'
                    if (globalRenderCallback) globalRenderCallback()
                }
            }
            
            var measurementUpdated = false
            if (data.isBroadcasting && audioElement && isPlaying) {
                var currentTime = audioElement.currentTime || 0
                var targetPosition = data.elapsed || 0
                
                if (currentTime > 0.3 && targetPosition > 0) {
                    var deviation = (currentTime - targetPosition) * 1000
                    if (Math.abs(deviation) < 500 && Math.abs(deviation) > 1) {
                        var corrected = Math.abs(deviation) * CORRECTION_FACTOR
                        if (corrected < 1) corrected = 1
                        if (corrected > 120) corrected = 120
                        
                        perceivedLatencyHistory.push(corrected)
                        if (perceivedLatencyHistory.length > LATENCY_HISTORY_MAX) {
                            perceivedLatencyHistory.shift()
                        }
                        
                        var sorted = [...perceivedLatencyHistory].sort((a, b) => a - b)
                        var mid = Math.floor(sorted.length / 2)
                        var median = sorted.length % 2 === 0 
                            ? (sorted[mid - 1] + sorted[mid]) / 2 
                            : sorted[mid]
                        
                        perceivedLatency = Math.round(median)
                        hasValidLatencyData = true
                        isFirstMeasurement = false
                        measurementUpdated = true
                        
                        if (perceivedLatency < 10) {
                            signalBars = 4
                        } else if (perceivedLatency < 30) {
                            signalBars = 4
                        } else if (perceivedLatency < 50) {
                            signalBars = 3
                        } else if (perceivedLatency < 80) {
                            signalBars = 2
                        } else if (perceivedLatency < 120) {
                            signalBars = 1
                        } else {
                            signalBars = 0
                        }
                        
                        if (globalRenderCallback) globalRenderCallback()
                    }
                }
            }
            
            if (!hasValidLatencyData && pollAttemptCount > 3) {
                if (globalRenderCallback) globalRenderCallback()
            }
            
            if (globalRenderCallback) globalRenderCallback()
            
        } catch (e) {
            if (globalRenderCallback) globalRenderCallback()
        }
    }

    function resetMeasurementState() {
        isFirstMeasurement = false
        if (perceivedLatencyHistory.length === 0) {
            hasValidLatencyData = false
        }
    }

    // ===== NTP 同步 =====
    function syncNetworkTime() {
        if (!keepAlive || !ws || ws.readyState !== 1) {
            return Promise.resolve(false)
        }
        return new Promise((resolve) => {
            const samples = []
            let completed = 0
            let isResolved = false
            let timeoutHandlers = []

            function cleanup() {
                for (const t of timeoutHandlers) {
                    clearTimeout(t)
                }
                timeoutHandlers = []
            }

            function doPing() {
                if (isResolved) return
                if (!ws || ws.readyState !== 1) {
                    if (!isResolved) { 
                        isResolved = true
                        cleanup()
                        resolve(false)
                    }
                    return
                }

                const startTime = Date.now()
                const timeout = setTimeout(() => {
                    completed++
                    if (completed < NTP_SAMPLES && !isResolved) {
                        doPing()
                    } else if (!isResolved) {
                        isResolved = true
                        cleanup()
                        processSamples()
                    }
                }, 2000)
                timeoutHandlers.push(timeout)

                const handler = function(event) {
                    try {
                        const msg = JSON.parse(event.data)
                        if (msg.type === 'pong') {
                            clearTimeout(timeout)
                            ws.removeEventListener('message', handler)
                            const endTime = Date.now()
                            const rtt = endTime - startTime
                            const estimatedServerTime = msg.serverTime + (rtt / 2)
                            const offset = estimatedServerTime - endTime
                            samples.push({ offset, rtt })
                            completed++
                            if (completed < NTP_SAMPLES && !isResolved) {
                                setTimeout(doPing, 100)
                            } else if (!isResolved) {
                                isResolved = true
                                cleanup()
                                processSamples()
                            }
                        }
                    } catch (e) {
                        completed++
                        if (completed < NTP_SAMPLES && !isResolved) {
                            setTimeout(doPing, 200)
                        } else if (!isResolved) {
                            isResolved = true
                            cleanup()
                            processSamples()
                        }
                    }
                }
                ws.addEventListener('message', handler)
                try {
                    ws.send(JSON.stringify({ type: 'ping', timestamp: startTime }))
                } catch (e) {
                    clearTimeout(timeout)
                    completed++
                    if (completed < NTP_SAMPLES && !isResolved) {
                        setTimeout(doPing, 200)
                    } else if (!isResolved) {
                        isResolved = true
                        cleanup()
                        processSamples()
                    }
                }
            }

            function processSamples() {
                if (isResolved) return
                isResolved = true
                cleanup()
                
                if (samples.length === 0) {
                    resolve(false)
                    return
                }
                
                samples.sort((a, b) => a.rtt - b.rtt)
                const best = samples.slice(0, Math.min(NTP_BEST_COUNT, samples.length))
                
                let totalWeight = 0
                let weightedOffset = 0
                for (const s of best) {
                    const weight = 1 / (s.rtt + 1)
                    weightedOffset += s.offset * weight
                    totalWeight += weight
                }
                const avgOffset = weightedOffset / totalWeight
                const avgRtt = best.reduce((s, v) => s + v.rtt, 0) / best.length
                
                ntpTimeOffset = avgOffset
                ntpSyncDelay = Math.round(avgRtt / 2)
                lastNtpSyncTime = Date.now()
                
                if (ntpLastUpdateTime > 0) {
                    const timeDelta = (lastNtpSyncTime - ntpLastUpdateTime) / 1000
                    const offsetDelta = ntpTimeOffset - ntpLastOffset
                    if (timeDelta > 1) {
                        ntpDriftRate = offsetDelta / timeDelta
                        if (Math.abs(ntpDriftRate) > 0.5) {
                            ntpDriftRate = 0
                        }
                    }
                }
                ntpLastOffset = ntpTimeOffset
                ntpLastUpdateTime = lastNtpSyncTime
                
                if (globalRenderCallback) globalRenderCallback()
                resolve(true)
            }

            doPing()
        })
    }

    function startNtpSync() {
        setTimeout(() => {
            if (ws && ws.readyState === 1) {
                syncNetworkTime().catch(() => {})
            }
        }, 1500)
        
        const syncLoop = () => {
            if (keepAlive && ws && ws.readyState === 1) {
                if (Date.now() - lastNtpSyncTime > NTP_SYNC_INTERVAL) {
                    syncNetworkTime().catch(() => {})
                }
            }
            setTimeout(syncLoop, 5000)
        }
        syncLoop()
    }

    function formatTime(seconds) {
        if (!seconds || seconds <= 0) return '00:00'
        const mins = Math.floor(seconds / 60)
        const secs = Math.floor(seconds % 60)
        return String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0')
    }

    function formatDuration(seconds) {
        if (!seconds || seconds <= 0) return '--:--'
        const mins = Math.floor(seconds / 60)
        const secs = Math.floor(seconds % 60)
        return String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0')
    }

    function getTrackHash(track) {
        if (!track) return ''
        const data = track.name + '-' + (track.size || '')
        let hash = 0
        for (let i = 0; i < data.length; i++) {
            const char = data.charCodeAt(i)
            hash = ((hash << 5) - hash) + char
            hash = hash & hash
        }
        return Math.abs(hash).toString(36).substring(0, 8)
    }

    function startCountdown(duration) {
        stopCountdown()
        remainingTime = duration || 0
        countdownTimer = setInterval(() => {
            if (remainingTime > 0) {
                remainingTime--
                if (globalRenderCallback) globalRenderCallback()
            }
        }, 1000)
    }

    function stopCountdown() {
        if (countdownTimer) {
            clearInterval(countdownTimer)
            countdownTimer = null
        }
        remainingTime = 0
    }

    function startPlaylistRefresh() {
        stopPlaylistRefresh()
        refreshTimer = setInterval(() => {
            if (keepAlive && !isUserDisconnect) {
                loadPlaylist(true)
            }
        }, PLAYLIST_REFRESH_INTERVAL)
    }

    function stopPlaylistRefresh() {
        if (refreshTimer) {
            clearInterval(refreshTimer)
            refreshTimer = null
        }
    }

    function startPolling() {
        stopPolling()
        startEventLoop()
        setTimeout(pollServerState, 100)
        pollTimer = setInterval(() => {
            if (keepAlive) pollServerState()
        }, SYNC_POLL_INTERVAL)
    }

    function stopPolling() {
        if (pollTimer) {
            clearInterval(pollTimer)
            pollTimer = null
        }
        stopEventLoop()
    }

    async function loadCastQueue(force) {
        if (!keepAlive) return
        try {
            const url = getServerBase() + '/~/api/music/cast/queue?since=' + encodeURIComponent(force ? 0 : castQueueRevision)
            const res = await fetch(url, { credentials: 'include', cache: 'no-store' })
            if (!res.ok) return
            const data = await res.json()
            if (data.unchanged) return
            castQueueRevision = data.revision || castQueueRevision
            if (Array.isArray(data.queue)) castQueue = data.queue
            if (globalRenderCallback) globalRenderCallback()
        } catch (e) {}
    }

    function stopEventLoop() {
        if (eventAbort) {
            try { eventAbort.abort() } catch (e) {}
            eventAbort = null
        }
        eventConnected = false
        eventRunning = false
    }

    function isTransportOnline() {
        return !!(keepAlive && !isUserDisconnect && ((ws && ws.readyState === 1) || eventConnected))
    }

    function startEventLoop() {
        if (eventRunning) return
        eventRunning = true
        eventConnected = false
        eventAbort = new AbortController()
        const loop = async () => {
            while (keepAlive && !isUserDisconnect && eventAbort) {
                try {
                    const url = getServerBase() + '/~/api/music/events?since=' + encodeURIComponent(eventRevision)
                    const res = await fetch(url, { credentials: 'include', signal: eventAbort.signal, cache: 'no-store' })
                    if (res.status === 404) {
                        eventRunning = false
                        return
                    }
                    if (!res.ok) throw new Error('events ' + res.status)
                    const data = await res.json()
                    eventConnected = true
                    if (typeof data.revision === 'number') eventRevision = data.revision
                    if (data.reset) {
                        playlistRevision = 0
                        castQueueRevision = 0
                        statusSeq = -1
                        loadPlaylist(true)
                        loadCastQueue(true)
                        continue
                    }
                    const events = Array.isArray(data.events) ? data.events : []
                    for (const ev of events) {
                        try { handleMessage(ev) } catch (e) {}
                    }
                } catch (e) {
                    if (!keepAlive || isUserDisconnect || !eventAbort || e.name === 'AbortError') break
                    eventConnected = false
                    await new Promise(function(resolve) { setTimeout(resolve, 1000) })
                }
            }
            eventRunning = false
        }
        loop()
    }

    function getDisplayTracks() {
        return playlist.map((t, idx) => ({
            id: t.id || getTrackHash(t),
            name: t.name || 'Unknown',
            fileName: t.fileName || t.name,
            url: t.url || '',
            duration: t.duration || null,
            index: idx,
            isCurrent: idx === currentIndex,
            isPlaying: idx === currentIndex && isBroadcasting
        }))
    }

    async function pollServerState() {
        if (!keepAlive || isPollingSync) return
        isPollingSync = true
        
        try {
            const url = getServerBase() + '/~/api/music/status?since=' + encodeURIComponent(statusSeq)
            const statusStartedAt = performance.now()
            const res = await fetch(url, { credentials: 'include', cache: 'no-store' })
            if (!res.ok) { isPollingSync = false; return }
            const data = await res.json()
            if (typeof data.seq === 'number') statusSeq = data.seq
            applyStatusLatency(data, performance.now() - statusStartedAt)

            if (data.cast && data.cast.active) {
                isCasting = true
                castActive = data.cast
                castPaused = data.cast.status === 'paused'
                castIsLive = !!data.cast.live
                castIsProgressive = !!data.cast.transcoding
            } else if (!data.isCasting) {
                isCasting = false
                castActive = null
                castPaused = false
                castIsLive = false
            castIsProgressive = false
            }
            if (pendingCastSeek && data.cast && !data.cast.caching && !data.cast.transcoding) {
                const pending = pendingCastSeek
                pendingCastSeek = null
                const pendingDuration = Math.min(pending.duration || 180, totalDuration || pending.duration || 180)
                seekCastAudio(pending.target, pendingDuration, pending.trackName)
            }
            if (!data.isCasting) pendingCastSeek = null
            if (eventRevision < 0 && typeof data.eventRevision === 'number') {
                eventRevision = data.eventRevision
            }
            if (typeof data.playlistRevision === 'number' && data.playlistRevision !== playlistRevision) {
                loadPlaylist(true)
            }
            if (typeof data.castQueueRevision === 'number' && data.castQueueRevision !== castQueueRevision) {
                loadCastQueue()
            }

            if (data.isBroadcasting !== isBroadcasting) {
                isBroadcasting = data.isBroadcasting
                if (!isBroadcasting) {
                    stopAudio()
                    stopCountdown()
                    if (globalRenderCallback) globalRenderCallback()
                    isPollingSync = false
                    return
                }
            }
            
            if (!isBroadcasting) {
                isPollingSync = false
                return
            }
            
            const serverTrack = data.currentTrack
            if (!serverTrack || !serverTrack.name) {
                isPollingSync = false
                return
            }
            
            const serverTrackName = serverTrack.name
            const serverTrackId = serverTrack.id || ''
            const serverTrackUrl = serverTrack.url || ''
            const serverDuration = serverTrack.duration || 180
            const serverFileUrl = serverTrackUrl
            
            // 用 id 或 url 判定切歌，避免“同名不同曲”被误判为没变
            const currentTrackName = currentTrack ? currentTrack.name : ''
            const currentTrackId = currentTrack ? (currentTrack.id || '') : ''
            const currentTrackUrl = currentTrack ? (currentTrack.url || '') : ''
            const isTrackChanged = (serverTrackId && currentTrackId && serverTrackId !== currentTrackId) ||
                (serverTrackUrl && currentTrackUrl && serverTrackUrl !== currentTrackUrl) ||
                (!serverTrackId && !currentTrackId && currentTrackName !== serverTrackName)
            
            if (isTrackChanged) {
                currentTrack = serverTrack
                totalDuration = serverDuration
                lastCastSyncSeekAt = 0
                lastCastSyncSeekTrack = serverTrackId
                stopAudio()
                isWaitingForNext = false
                resetMeasurementState()
                
                const elapsed = data.elapsed || 0
                const targetPos = Math.min(elapsed, serverDuration - 0.5)
                const castTrack = !!(serverTrack.cast || isCasting)
                if (castTrack) isCasting = true
                
                const success = playAudioWithSync(serverFileUrl, targetPos, serverDuration, serverTrackName)
                if (success) {
                    isBroadcasting = true
                    isInitialized = true
                    broadcastStartTime = data.startTime || Date.now()
                    updateStatus(castTrack ? ('Casting: ' + serverTrackName) : serverTrackName, castTrack ? 'cast' : 'playing')
                    startCountdown(serverDuration - targetPos)
                }
                if (globalRenderCallback) globalRenderCallback()
                isPollingSync = false
                return
            }

            if (serverDuration && Math.abs(serverDuration - totalDuration) > 2) {
                totalDuration = serverDuration
                sqTotalDuration = serverDuration
                if (currentTrack) currentTrack.duration = serverDuration
            }
            
            if (audioElement && isPlaying && audioElement.duration > 0) {
                const remaining = Math.max(0, Math.floor(audioElement.duration - (audioElement.currentTime || 0)))
                if (remaining !== remainingTime) {
                    remainingTime = remaining
                    if (globalRenderCallback) globalRenderCallback()
                }
            }

            // 沒有即時 WS（或 WS 被擋）時，用輪詢補上投播 Seek。
            // 一次 seek 後冷卻 10 秒，避免每秒硬拉 currentTime 造成「卡住抽搐」。
            const castCaching = !!(data.cast && data.cast.caching)
            if (isCasting && !castIsLive && !castIsProgressive && !castCaching && data.cast && data.cast.active && audioElement &&
                !audioElement.paused && audioElement.readyState >= 2) {
                const serverElapsed = Number(data.cast.elapsed) || 0
                const localElapsed = audioElement.currentTime || 0
                const syncGap = Math.abs(serverElapsed - localElapsed)
                if (syncGap > 3.0) {
                    const nowSeek = Date.now()
                    if (nowSeek - lastCastSyncSeekAt > 10000 || lastCastSyncSeekTrack !== serverTrackId) {
                        const target = Math.max(0, Math.min(serverElapsed, (audioElement.duration || serverDuration) - 0.5))
                        seekCastAudio(target, serverDuration, serverTrackName)
                        lastCastSyncSeekAt = nowSeek
                        lastCastSyncSeekTrack = serverTrackId
                    }
                }
            }
            
        } catch (e) {} finally {
            isPollingSync = false
        }
    }

    function createAudioElement() {
        if (audioElement) {
            try {
                audioElement.pause()
                audioElement.src = ''
                const events = ['canplay', 'ended', 'error', 'loadedmetadata', 'playing', 'waiting', 'stalled', 'timeupdate']
                events.forEach(function(event) {
                    audioElement.removeEventListener(event, onCanPlay)
                    audioElement.removeEventListener(event, onEnded)
                    audioElement.removeEventListener(event, onError)
                    audioElement.removeEventListener(event, onLoadedMetadata)
                    audioElement.removeEventListener(event, onPlaying)
                    audioElement.removeEventListener(event, onWaiting)
                    audioElement.removeEventListener(event, onStalled)
                    audioElement.removeEventListener(event, onTimeUpdate)
                })
            } catch (e) {}
            audioElement = null
        }

        audioElement = new Audio()
        // 只先取 metadata；播放時瀏覽器再用 Range 取當前需要的區塊，
        // 不要在切歌前把整首檔案 preload 完。
        audioElement.preload = 'metadata'
        audioElement.volume = 0.8
        try { audioElement.setAttribute('playsinline', '') } catch (e) {}
        try { audioElement.setAttribute('webkit-playsinline', '') } catch (e) {}
        try {
            audioElement.style.display = 'none'
            if (document.body) document.body.appendChild(audioElement)
        } catch (e) {}

        audioElement.addEventListener('canplay', onCanPlay)
        audioElement.addEventListener('ended', onEnded)
        audioElement.addEventListener('error', onError)
        audioElement.addEventListener('loadedmetadata', onLoadedMetadata)
        audioElement.addEventListener('playing', onPlaying)
        audioElement.addEventListener('waiting', onWaiting)
        audioElement.addEventListener('stalled', onStalled)
        audioElement.addEventListener('timeupdate', onTimeUpdate)

        isAudioLoaded = false
        isAudioPlayCalled = false
        isWaitingForNext = false

        return audioElement
    }

    function onTimeUpdate() {
        if (isUnlockingAudio || castIsLive || castIsProgressive) return
        if (audioElement && isPlaying && audioElement.duration > 0) {
            const remaining = Math.max(0, Math.floor(audioElement.duration - (audioElement.currentTime || 0)))
            if (remaining !== remainingTime) {
                remainingTime = remaining
                if (globalRenderCallback) globalRenderCallback()
            }
        }
    }

    function onCanPlay() {
        if (isUnlockingAudio) return
        isAudioLoaded = true
        if (globalRenderCallback) globalRenderCallback()
    }

    function onLoadedMetadata() {
        if (isUnlockingAudio || castIsLive || castIsProgressive) return
        if (audioElement && audioElement.duration > 0) {
            totalDuration = audioElement.duration
            if (globalRenderCallback) globalRenderCallback()
        }
    }

    function onPlaying() {
        if (isUnlockingAudio) return
        isPlaying = true
        isAudioLoaded = true
        resetMeasurementState()
        if (audioElement && audioElement.duration > 0 && !castIsLive && !castIsProgressive) {
            const remaining = Math.max(0, Math.floor(audioElement.duration - (audioElement.currentTime || 0)))
            remainingTime = remaining
            startCountdown(remaining)
        }
        if (globalRenderCallback) globalRenderCallback()
    }

    function onWaiting() {
        if (globalRenderCallback) globalRenderCallback()
    }

    function onStalled() {
        if (audioElement && isPlaying) {
            audioElement.play().catch(() => {})
        }
    }

    function onEnded() {
        if (isUnlockingAudio) return
        isPlaying = false
        isWaitingForNext = false
        stopCountdown()
        if (isBroadcasting && !isScheduledPlay && ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'syncRequest' }))
        } else if (isBroadcasting && !isScheduledPlay) {
            // WS 非 1：等 WS 恢复后补发 syncRequest，避免卡在“等待下一首”
            var tries = 0
            var retry = function() {
                if (tries++ > 10) return
                if (ws && ws.readyState === 1) {
                    ws.send(JSON.stringify({ type: 'syncRequest' }))
                } else {
                    setTimeout(retry, 500)
                }
            }
            setTimeout(retry, 500)
        }
        if (globalRenderCallback) globalRenderCallback()
    }

    function onError(e) {
        if (isUnlockingAudio || !audioElement || !audioElement.src) return
        isPlaying = false
        isAudioLoaded = false
        stopCountdown()
        audioLoadAttempts++
        if (audioLoadAttempts < 3 && currentTrack && currentTrack.url) {
            setTimeout(() => {
                playAudioWithSync(currentTrack.url, 0, totalDuration, currentTrack?.name)
            }, 2000)
        }
        if (globalRenderCallback) globalRenderCallback()
    }

    function seekCastAudio(target, duration, trackName) {
        const token = ++castSeekToken
        castSeekUntil = Date.now() + 2500
        if (audioReadyCleanup) {
            try { audioReadyCleanup() } catch (e) {}
            audioReadyCleanup = null
        }
        const maxDuration = Math.max(1, Number(duration) || totalDuration || 180)
        const safeTarget = Math.min(Math.max(0, Number(target) || 0), maxDuration - 0.5)
        // 共享快取還在成長時先記住最後目標，等檔案完整後再一次 seek，
        // 避免對 chunked/growing response 反覆 seek 被瀏覽器拉回 0。
        if (isCasting && castActive && castActive.caching && !castActive.live) {
            pendingCastSeek = { target: safeTarget, duration: maxDuration, trackName: trackName, at: Date.now() }
            return
        }
        pendingCastSeek = null
        if (!audioElement || !audioElement.src || audioElement.readyState < 1) {
            if (currentTrack && currentTrack.url) {
                playAudioWithSync(currentTrack.url, safeTarget, duration || totalDuration || 180, trackName || currentTrack.name)
            }
            return
        }
        const wasPlaying = !audioElement.paused
        const shouldResume = wasPlaying || isPlaying || (isBroadcasting && !castPaused)
        try {
            audioElement.pause()
            audioElement.currentTime = safeTarget
        } catch (e) {}
        let done = false
        const resume = function() {
            if (done || token !== castSeekToken) return
            done = true
            try { audioElement.removeEventListener('seeked', resume) } catch (e) {}
            // 成長中的 /cast 串流有時不允許就地 seek，瀏覽器會把 currentTime 拉回 0。
            // 這時改用新的 Range 請求重新載入目標位置，避免先播 0 秒再跳。
            if (Math.abs((audioElement.currentTime || 0) - safeTarget) > 2) {
                if (currentTrack && currentTrack.url) {
                    lastLoadedTrackId = ''
                    lastLoadedTrackUrl = ''
                    playAudioWithSync(currentTrack.url, safeTarget, duration || totalDuration || 180, trackName || currentTrack.name)
                }
                return
            }
            if (shouldResume) audioElement.play().catch(function() {})
        }
        try { audioElement.addEventListener('seeked', resume, { once: true }) } catch (e) {}
        setTimeout(resume, 1500)
    }

    function playAudioWithSync(url, position, duration, trackName) {
        try {
            if (!url) return false
            if (!isAudioOwner) return false

            const fullUrl = buildFullUrl(url)

            if (audioReadyCleanup) {
                try { audioReadyCleanup() } catch (e) {}
                audioReadyCleanup = null
            }
            audioUnlockToken++
            isUnlockingAudio = false
            // iOS/iPadOS：保留同一個 audio element，切歌只換 src。
            // 每次 new Audio() 都會被 Safari 當成新的媒體元素，重新要求手勢解鎖。
            if (!audioElement) createAudioElement()
            try { audioElement.pause() } catch (e) {}
            // 去掉 removeAttribute('src') + load() 的双重建：只换 src 再 load 一次
            isAudioLoaded = false
            isAudioPlayCalled = false
            isPlaying = false
            isWaitingForNext = false
            audioLoadAttempts = 0
            stopCountdown()
            resetMeasurementState()

            const expectedPlayTime = performance.now()
            const urlWithTs = fullUrl + (fullUrl.includes('?') ? '&' : '?') + 't=' + Date.now()
            audioElement.src = urlWithTs
            audioElement.load()

            const seekPosition = Math.min(Math.max(position || 0, 0), (duration || 180) - 0.5)

            let readyCalled = false
            let readyTimer = null
            const cleanupReady = function() {
                if (readyTimer) {
                    clearTimeout(readyTimer)
                    readyTimer = null
                }
                if (audioElement) {
                    audioElement.removeEventListener('loadedmetadata', onReady)
                    audioElement.removeEventListener('canplay', onReady)
                }
                if (audioReadyCleanup === cleanupReady) audioReadyCleanup = null
            }
            audioReadyCleanup = cleanupReady
            const onReady = function() {
                if (audioReadyCleanup !== cleanupReady) return
                if (readyCalled) return
                readyCalled = true
                cleanupReady()

                if (audioElement.duration > 0 && seekPosition > 0) {
                    const targetSeek = Math.min(seekPosition, audioElement.duration - 0.5)
                    audioElement.currentTime = targetSeek
                }

                const playPromise = audioElement.play()
                if (playPromise !== undefined) {
                    playPromise.then(() => {
                        isPlaying = true
                        isAudioLoaded = true
                        isAudioPlayCalled = true
                        broadcastStartTime = Date.now()
                        updateStatus(isCasting ? ('Casting: ' + trackName) : trackName, isCasting ? 'cast' : 'playing')
                        
                        const actualPlayTime = performance.now()
                        const rawLatency = actualPlayTime - expectedPlayTime
                        if (rawLatency > 0 && rawLatency < 800) {
                            recordPerceivedLatency(rawLatency)
                        }
                        
                        if (audioElement && audioElement.duration > 0) {
                            const remaining = Math.max(0, Math.floor(audioElement.duration - (audioElement.currentTime || 0)))
                            remainingTime = remaining
                            startCountdown(remaining)
                        }
                        if (globalRenderCallback) globalRenderCallback()
                    }).catch((e) => {
                        isPlaying = false
                        isAudioLoaded = false
                        isAudioPlayCalled = false
                        if (e.name === 'NotAllowedError') {
                            updateStatus('Tap to resume audio', 'idle')
                            armAudioUnlock()
                        }
                        if (globalRenderCallback) globalRenderCallback()
                    })
                }
            }

            audioElement.addEventListener('loadedmetadata', onReady, { once: true })
            audioElement.addEventListener('canplay', onReady, { once: true })

            if (audioElement.readyState >= 2) {
                readyTimer = setTimeout(onReady, 100)
            }

            readyTimer = setTimeout(function() {
                if (!readyCalled) onReady()
            }, 5000)

            if (trackName) {
                if (!currentTrack) currentTrack = {}
                currentTrack.name = trackName
                currentTrack.duration = duration || 180
                updateStatus('\uFE0E⏳ Loading ' + trackName, 'idle')
            }

            isBroadcasting = true
            isInitialized = true
            if (globalRenderCallback) globalRenderCallback()
            return true
        } catch (e) {
            return false
        }
    }

    function getSilentAudioUri() {
        if (silentAudioUri) return silentAudioUri
        try {
            const sampleRate = 8000
            const samples = 800
            const buffer = new ArrayBuffer(44 + samples * 2)
            const view = new DataView(buffer)
            const write = function(offset, text) {
                for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
            }
            write(0, 'RIFF')
            view.setUint32(4, 36 + samples * 2, true)
            write(8, 'WAVE')
            write(12, 'fmt ')
            view.setUint32(16, 16, true)
            view.setUint16(20, 1, true)
            view.setUint16(22, 1, true)
            view.setUint32(24, sampleRate, true)
            view.setUint32(28, sampleRate * 2, true)
            view.setUint16(32, 2, true)
            view.setUint16(34, 16, true)
            write(36, 'data')
            view.setUint32(40, samples * 2, true)
            silentAudioUri = 'data:audio/wav;base64,' + btoa(String.fromCharCode.apply(null, new Uint8Array(buffer)))
        } catch (e) {
            silentAudioUri = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA='
        }
        return silentAudioUri
    }

    function unlockAudio() {
        try {
            if (!isAudioOwner) return
            if (castPaused) return
            if (!audioElement) createAudioElement()
            if (!audioElement) return

            // 已經有當前曲目：直接用同一個 element 播放，讓 iOS 記住解鎖。
            if (audioElement.src && audioElement.paused && !audioElement.ended) {
                alignExistingAudioToBroadcast()
                audioElement.play().catch(function() {})
                return
            }
            if (audioElement.src) return

            // 尚無曲目：播 0.1 秒靜音解鎖同一個 audio element。
            const volume = audioElement.volume
            const token = ++audioUnlockToken
            const silent = getSilentAudioUri()
            isUnlockingAudio = true
            audioElement.volume = 0
            audioElement.src = silent
            audioElement.play().then(function() {
                if (token !== audioUnlockToken || audioElement.src !== silent) return
                try {
                    audioElement.pause()
                    audioElement.removeAttribute('src')
                    audioElement.load()
                } catch (e) {}
                audioElement.volume = volume
                isUnlockingAudio = false
            }).catch(function() {
                if (token !== audioUnlockToken) return
                audioElement.volume = volume
                isUnlockingAudio = false
            })
        } catch (e) {
            isUnlockingAudio = false
        }
    }

    function onAudioGesture() {
        if (!keepAlive) return
        // 使用者在這一個分頁點擊，代表要由這頁出聲；同一瀏覽器仍只保留一個 owner。
        if (!isAudioOwner) claimAudioOwnership(true)
        if (!isAudioOwner) return
        // 先在同一個 gesture 內直接 play()，iOS 才不會把後續 play 當成新的自動播放。
        if (audioElement && audioElement.src && audioElement.paused && !audioElement.ended) {
            if (audioElement.src.indexOf('data:audio') !== 0) alignExistingAudioToBroadcast()
            const playing = audioElement.play()
            if (playing && playing.catch) playing.catch(function() { armAudioUnlock() })
            if (audioElement.src.indexOf('data:audio') !== 0) return
        }
        unlockAudio()
        if (isBroadcasting && currentTrack && currentTrack.url) {
            setTimeout(function() { resumeAudioAsOwner() }, 80)
        }
    }

    function armAudioUnlock() {
        if (audioUnlockArmed) return
        audioUnlockArmed = true
        const events = ['pointerdown', 'touchend', 'click', 'keydown']
        const handler = function() {
            try {
                events.forEach(function(name) {
                    document.removeEventListener(name, handler, true)
                })
            } catch (e) {}
            audioUnlockArmed = false
            unlockAudio()
        }
        events.forEach(function(name) {
            document.addEventListener(name, handler, { capture: true, passive: true })
        })
    }

    function tryResumeAudio() {
        if (!keepAlive || !isBroadcasting || castPaused) return
        if (!audioElement || !audioElement.paused || audioElement.ended || isWaitingForNext) return
        alignExistingAudioToBroadcast()
        audioElement.play().catch(function() { armAudioUnlock() })
    }

    document.addEventListener('visibilitychange', function() {
        if (!document.hidden) tryResumeAudio()
    })
    window.addEventListener('focus', tryResumeAudio)
    window.addEventListener('pageshow', tryResumeAudio)

    function resumeAudioOnInteraction() {
        document.removeEventListener('click', resumeAudioOnInteraction)
        unlockAudio()
    }

    function stopAudio() {
        if (audioReadyCleanup) {
            try { audioReadyCleanup() } catch (e) {}
            audioReadyCleanup = null
        }
        if (audioElement) {
            try {
                audioElement.pause()
                audioElement.removeAttribute('src')
                audioElement.load()
            } catch (e) {}
        }
        isPlaying = false
        isAudioLoaded = false
        isAudioPlayCalled = false
        isScheduledPlay = false
        isWaitingForNext = false
        pendingSyncPlay = null
        stopCountdown()
        if (trackSwitchTimer) {
            clearTimeout(trackSwitchTimer)
            trackSwitchTimer = null
        }
        window._lastCheckTime = null
        window._lastCheckPosition = null
        if (globalRenderCallback) globalRenderCallback()
    }

    function scheduleSyncPlay(audioData) {
        const { url, position, duration, trackName, scheduledTime } = audioData
        
        const now = getNetworkTime()
        const delay = scheduledTime - now
        
        if (delay <= 0) {
            return playAudioWithSync(url, position, duration, trackName)
        }
        
        isScheduledPlay = true
        pendingSyncPlay = { url, position, duration, trackName, scheduledTime }
        if (globalRenderCallback) globalRenderCallback()
        
        const timerId = setTimeout(() => {
            isScheduledPlay = false
            pendingSyncPlay = null
            if (!isBroadcasting) return
            playAudioWithSync(url, position, duration, trackName)
        }, delay)
        
        if (window._musicSyncTimer) {
            clearTimeout(window._musicSyncTimer)
        }
        window._musicSyncTimer = timerId
        
        updateStatus((isCasting ? '\uFE0E⏳ Casting: ' : '\uFE0E⏳ ') + (trackName || 'Unknown') + ' (' + (delay/1000).toFixed(1) + 's)', isCasting ? 'cast' : 'playing')
        return true
    }

    function connect() {
        if (ws && ws.readyState === 1) return
        if (isConnecting) return
        if (!keepAlive) return
        if (isUserDisconnect) return

        try {
            isConnecting = true
            isManualClose = false
            const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
            const wsUrl = wsProto + '//' + window.location.hostname + ':' + WS_PORT
            ws = new WebSocket(wsUrl)

            const connectTimeout = setTimeout(function() {
                if (isConnecting) {
                    ws.close()
                    isConnecting = false
                    if (!isUserDisconnect && !isManualClose && keepAlive) {
                        reconnectTimeoutId = setTimeout(connect, 5000)
                    }
                }
            }, 10000)

            ws.onopen = function() {
                clearTimeout(connectTimeout)
                isConnecting = false
                if (!isCasting && !isBroadcasting) updateStatus('Connected - Syncing...', 'idle')
                ws.send(JSON.stringify({
                    type: 'identify',
                    username: username,
                    clientId: myId
                }))
                syncNetworkTime().then(() => startNtpSync())
                
                isAudioLoaded = false
                isAudioPlayCalled = false
                
                setTimeout(function() {
                    loadPlaylist(false).then(function() {
                        if (ws && ws.readyState === 1) {
                            ws.send(JSON.stringify({ type: 'syncRequest' }))
                        }
                        if (globalRenderCallback) globalRenderCallback()
                    })
                }, 500)
                
                if (ws && ws.readyState === 1) {
                    ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }))
                }
                
                if (globalRenderCallback) globalRenderCallback()
            }

            ws.onmessage = function(event) {
                try {
                    const msg = JSON.parse(event.data)
                    wsMessageTimestamp = Date.now()
                    lastActivityTime = Date.now()
                    handleMessage(msg)
                } catch (e) {}
            }

            ws.onclose = function() {
                clearTimeout(connectTimeout)
                isConnecting = false
                if (!isUserDisconnect && !isManualClose && keepAlive) {
                    if (reconnectTimeoutId) {
                        clearTimeout(reconnectTimeoutId)
                    }
                    reconnectTimeoutId = setTimeout(connect, 5000)
                    updateStatus('Reconnecting...', 'offline')
                } else if (isUserDisconnect) {
                    updateStatus('Offline', 'offline')
                } else {
                    isBroadcasting = false
                    isPlaying = false
                    stopCountdown()
                    updateStatus('Disconnected', 'offline')
                }
                if (globalRenderCallback) globalRenderCallback()
            }

            ws.onerror = function() {
                clearTimeout(connectTimeout)
                updateStatus('Connection error', 'offline')
            }
        } catch (e) {
            isConnecting = false
        }
    }

    function disconnectAll() {
        isManualClose = true
        if (reconnectTimeoutId) {
            clearTimeout(reconnectTimeoutId)
            reconnectTimeoutId = null
        }
        if (window._musicSyncTimer) {
            clearTimeout(window._musicSyncTimer)
            window._musicSyncTimer = null
        }
        if (trackSwitchTimer) {
            clearTimeout(trackSwitchTimer)
            trackSwitchTimer = null
        }
        if (ws) {
            try { ws.close(1000, 'User disconnect') } catch {}
            ws = null
        }
        isConnecting = false
        isBroadcasting = false
        isScheduledPlay = false
        isWaitingForNext = false
        pendingSyncPlay = null
        isInitialized = false
        stopAudio()
        stopCountdown()
        if (!isUserDisconnect) {
            updateStatus('Offline', 'offline')
        }
        if (globalRenderCallback) globalRenderCallback()
    }

    function applyCastTrack(track) {
        if (track && track.cast) {
            isCasting = true
            castPaused = false
            castIsLive = !!track.live
            castIsProgressive = !!track.transcoding
            castActive = {
                title: track.name || 'DLNA Cast',
                duration: track.duration || 0,
                artist: track.artist || '',
                live: !!track.live,
                startTime: broadcastStartTime
            }
            return true
        }
        isCasting = false
        castPaused = false
        castIsLive = false
        castIsProgressive = false
        castActive = null
        return false
    }

    function updateProgressDom(position, duration) {
        const now = Date.now()
        if (progressRenderInterval !== 250 && now > progressFastUntil) {
            progressRenderInterval = 250
        }
        if (now - lastProgressRenderAt < progressRenderInterval) return
        lastProgressRenderAt = now
        const pct = duration > 0 ? Math.max(0, Math.min(100, (position / duration) * 100)) : 0
        if (progressEl) {
            progressEl.style.width = pct.toFixed(2) + '%'
        }
        if (progressTextEl) {
            progressTextEl.textContent = formatTime(position) + ' / ' + formatTime(duration)
        }
    }

    function handleMessage(msg) {
        switch (msg.type) {
            case 'pong':
                if (globalRenderCallback) globalRenderCallback()
                break

            case 'sqInit': {
                sqEnabled = msg.enabled || true
                sqPlaybackStartTime = msg.playbackStartTime || Date.now()
                sqTotalDuration = msg.totalDuration || 180
                sqSyncDelay = msg.syncDelay || 20
                totalDuration = sqTotalDuration
                isWaitingForNext = false
                resetMeasurementState()

                if (!msg.track) break
                const incomingId = msg.track.id || getTrackHash(msg.track)
                const incomingUrl = msg.fileUrl || msg.track.url || ''
                lastCastSyncSeekAt = 0
                lastCastSyncSeekTrack = incomingId
                // 同一首曲目已加载且可播：只补状态，不重载
                if (lastLoadedTrackId === incomingId && lastLoadedTrackUrl === incomingUrl &&
                    audioElement && audioElement.src && audioElement.readyState >= 2) {
                    currentTrack = msg.track
                    applyCastTrack(msg.track)
                    isBroadcasting = true
                    isInitialized = true
                    if (globalRenderCallback) globalRenderCallback()
                    break
                }
                currentTrack = msg.track
                var castNow = applyCastTrack(msg.track)
                var fileUrl = msg.fileUrl || msg.track.url || ''
                var now = getNetworkTime()
                var elapsed = (now - sqPlaybackStartTime) / 1000
                var targetPosition = elapsed % totalDuration
                var scheduledTime = getNetworkTime() + sqSyncDelay
                lastLoadedTrackId = incomingId
                lastLoadedTrackUrl = incomingUrl
                lastLoadStartedAt = Date.now()
                suppressProgressSeekUntil = lastLoadStartedAt + PROGRESS_SEEK_COOLDOWN_MS
                progressFastUntil = Date.now() + 2000
                progressRenderInterval = 80

                if (audioElement && isPlaying && currentTrack.name !== audioElement.src) {
                    stopAudio()
                }

                if (getNetworkTime() >= scheduledTime - 100) {
                    var success = playAudioWithSync(fileUrl, targetPosition, totalDuration, currentTrack.name)
                    if (success) {
                        isBroadcasting = true
                        isInitialized = true
                        broadcastStartTime = Date.now()
                        updateStatus(castNow ? ('Casting: ' + currentTrack.name) : currentTrack.name, castNow ? 'cast' : 'playing')
                    }
                } else {
                    scheduleSyncPlay({
                        url: fileUrl,
                        position: targetPosition,
                        duration: totalDuration,
                        trackName: currentTrack.name,
                        scheduledTime: scheduledTime
                    })
                    isBroadcasting = true
                    isInitialized = true
                }
                if (globalRenderCallback) globalRenderCallback()
                break
            }

            case 'sqProgress': {
                if (sqEnabled && isBroadcasting) {
                    sqPlaybackStartTime = msg.playbackStartTime
                    sqTotalDuration = msg.totalDuration || totalDuration
                    totalDuration = sqTotalDuration

                    var networkNow = getNetworkTime()
                    var elapsed = (networkNow - sqPlaybackStartTime) / 1000
                    var targetPosition = elapsed % sqTotalDuration

                    // 冷静期内或 readyState 不足，不 seek；阈值放宽到 0.5s
                    if (Date.now() >= suppressProgressSeekUntil && audioElement && isPlaying && audioElement.readyState >= 3) {
                        var currentTime = audioElement.currentTime || 0
                        var diff = Math.abs(currentTime - targetPosition)
                        if (diff > 0.5 && targetPosition < sqTotalDuration) {
                            var seekTarget = Math.min(targetPosition, sqTotalDuration - 0.5)
                            if (seekTarget > 0 && seekTarget < sqTotalDuration) {
                                try { audioElement.currentTime = seekTarget } catch (e) {}
                            }
                        }
                        if (audioElement.paused && isPlaying) {
                            audioElement.play().catch(() => {})
                        }
                    }
                    updateProgressDom(targetPosition, sqTotalDuration)
                }
                break
            }

            case 'broadcastStart':
                isBroadcasting = true
                isWaitingForNext = false
                resetMeasurementState()
                if (msg.track) {
                    const incomingId2 = msg.track.id || getTrackHash(msg.track)
                    const incomingUrl2 = msg.fileUrl || msg.track.url || ''
                    currentTrack = msg.track
                    totalDuration = msg.track.duration || 180
                    broadcastStartTime = msg.startTime || Date.now()
                    var castNow2 = applyCastTrack(msg.track)
                    if (castActive) castActive.startTime = broadcastStartTime
                    // 与 sqInit 去重：同一 track.id + url 已加载则忽略
                    if (lastLoadedTrackId === incomingId2 && lastLoadedTrackUrl === incomingUrl2 &&
                        audioElement && audioElement.src && audioElement.readyState >= 2) {
                        if (globalRenderCallback) globalRenderCallback()
                        break
                    }
                    var fileUrl = msg.fileUrl || msg.track.url || ''

                    var elapsed = Math.floor((Date.now() - broadcastStartTime) / 1000)
                    var startPos = Math.min(elapsed, totalDuration - 0.5)

                    var scheduledTime = getNetworkTime() + (msg.syncDelay || 20)

                    if (window._musicSyncTimer) {
                        clearTimeout(window._musicSyncTimer)
                        window._musicSyncTimer = null
                    }

                    lastLoadedTrackId = incomingId2
                    lastLoadedTrackUrl = incomingUrl2
                    lastLoadStartedAt = Date.now()
                    suppressProgressSeekUntil = lastLoadStartedAt + PROGRESS_SEEK_COOLDOWN_MS
                    progressFastUntil = Date.now() + 2000
                    progressRenderInterval = 80

                    stopAudio()

                    if (getNetworkTime() >= scheduledTime - 100) {
                        var success = playAudioWithSync(fileUrl, startPos, totalDuration, msg.track.name)
                        if (success) {
                            isInitialized = true
                            updateStatus(castNow2 ? ('Casting: ' + msg.track.name) : msg.track.name, castNow2 ? 'cast' : 'playing')
                        }
                    } else {
                        scheduleSyncPlay({
                            url: fileUrl,
                            position: startPos,
                            duration: totalDuration,
                            trackName: msg.track.name,
                            scheduledTime: scheduledTime
                        })
                        isInitialized = true
                    }
                    if (globalRenderCallback) globalRenderCallback()
                }
                break

            case 'broadcastEnd':
                isBroadcasting = false
                isCasting = false
                castActive = null
                castPaused = false
                castQueue = []
                isInitialized = false
                isScheduledPlay = false
                isWaitingForNext = false
                pendingSyncPlay = null
                lastLoadedTrackId = ''
                lastLoadedTrackUrl = ''
                stopCountdown()
                if (window._musicSyncTimer) {
                    clearTimeout(window._musicSyncTimer)
                    window._musicSyncTimer = null
                }
                if (trackSwitchTimer) {
                    clearTimeout(trackSwitchTimer)
                    trackSwitchTimer = null
                }
                stopAudio()
                updateStatus('Broadcast ended', 'idle')
                progressRenderInterval = 250
                progressFastUntil = 0
                if (globalRenderCallback) globalRenderCallback()
                break

            case 'castPause':
                if (isCasting) {
                    castPaused = true
                    if (audioElement) {
                        try { audioElement.pause() } catch (e) {}
                    }
                    isPlaying = false
                    updateStatus('Cast paused: ' + (castActive ? castActive.title : ''), 'cast')
                }
                break

            case 'castResume':
                if (isCasting && currentTrack) {
                    castPaused = false
                    var resumeAt = msg.elapsed || 0
                    lastLoadedTrackId = ''
                    lastLoadedTrackUrl = ''
                    playAudioWithSync(currentTrack.url || '', resumeAt, currentTrack.duration || totalDuration, currentTrack.name)
                    isPlaying = true
                    updateStatus('Casting: ' + currentTrack.name, 'cast')
                }
                break

            case 'castSeek':
                if (isCasting && currentTrack && !castIsLive && !castIsProgressive) {
                    var seekAt = msg.elapsed || 0
                    seekCastAudio(seekAt, currentTrack.duration || totalDuration, currentTrack.name)
                    updateStatus('Casting: ' + currentTrack.name, 'cast')
                }
                break

            case 'castEnded':
                if (isCasting) {
                    updateStatus('Waiting for next cast…', 'cast')
                }
                break

            case 'state':
                isBroadcasting = !!msg.isBroadcasting
                isCasting = !!msg.isCasting
                castActive = msg.cast || null
                castPaused = !!(msg.cast && msg.cast.status === 'paused')
                castIsLive = !!(msg.cast && msg.cast.live)
                castIsProgressive = !!(msg.cast && msg.cast.transcoding)
                if (msg.currentTrack) currentTrack = msg.currentTrack
                if (msg.currentTrack && msg.currentTrack.duration) {
                    totalDuration = msg.currentTrack.duration
                    sqTotalDuration = msg.currentTrack.duration
                }
                if (typeof msg.currentIndex === 'number') currentIndex = msg.currentIndex
                if (typeof msg.playlistRevision === 'number' && msg.playlistRevision !== playlistRevision) {
                    loadPlaylist(true)
                }
                if (typeof msg.castQueueRevision === 'number' && msg.castQueueRevision !== castQueueRevision) {
                    loadCastQueue()
                }
                if (!isBroadcasting) {
                    stopAudio()
                    stopCountdown()
                }
                if (globalRenderCallback) globalRenderCallback()
                break

            case 'playlistUpdate':
                cachedPlaylist = msg.tracks || []
                currentIndex = msg.currentIndex || -1
                isBroadcasting = msg.isBroadcasting || false
                playlistLoaded = true
                lastPlaylistUpdate = Date.now()

                if (msg.musicFolderLocal) {
                    musicFolderLocal = msg.musicFolderLocal
                }

                playlist = cachedPlaylist.map(function(t) {
                    return {
                        id: t.id,
                        name: t.name,
                        fileName: t.fileName || t.name,
                        url: t.url || '',
                        duration: t.duration || null,
                        size: t.size || 0
                    }
                })

                if (msg.cast) {
                    isCasting = true
                    castActive = msg.cast
                    castIsLive = !!msg.cast.live
                    castIsProgressive = !!msg.cast.transcoding
                    if (msg.cast.status === 'paused') castPaused = true
                } else if (!msg.isCasting && !isCasting) {
                    castActive = null
                    castIsLive = false
            castIsProgressive = false
                }
                if (Array.isArray(msg.castQueue)) castQueue = msg.castQueue

                var current = cachedPlaylist.find(function(t) { return t.isCurrent })
                if (current) {
                    currentTrack = current
                    totalDuration = current.duration || 180
                }

                if (globalRenderCallback) globalRenderCallback()
                break
        }
    }

    function updateStatus(message, type) {
        statusMessage = message
        statusType = type || 'idle'
        if (globalRenderCallback) globalRenderCallback()
    }

    function showToast(message, duration) {
        toastMessage = message
        if (toastTimer) {
            clearTimeout(toastTimer)
            toastTimer = null
        }
        if (duration !== 0) {
            toastTimer = setTimeout(function() {
                toastMessage = ''
                if (globalRenderCallback) globalRenderCallback()
            }, duration || 2000)
        }
        if (globalRenderCallback) globalRenderCallback()
    }

    // ===== 已移除 handleEndCast：任何頁面都不再有打斷投播的入口 =====
    // 投播只能由 DLNA 控制端 Stop / Pause / 切歌，或由伺服器 castIdleTimeout 自然結束。

    async function loadPlaylist(silent) {
        if (!keepAlive || isLoadingPlaylist) return
        isLoadingPlaylist = true

        try {
            var url = getServerBase() + '/~/api/music/playlist?compact=1&since=' + encodeURIComponent(playlistRevision)
            var res = await fetch(url, { credentials: 'include', cache: 'no-store' })
            var data = await res.json()

            if (typeof data.revision === 'number') playlistRevision = data.revision
            if (typeof data.elapsed === 'number') {
                lastStatusElapsed = Number(data.elapsed) || 0
                lastStatusAt = Date.now()
            }
            if (!data.unchanged && Array.isArray(data.tracks)) {
                cachedPlaylist = data.tracks
                playlistLoaded = true
                lastPlaylistUpdate = Date.now()
                playlist = cachedPlaylist.map(function(t) {
                    return {
                        id: t.id,
                        name: t.name,
                        fileName: t.fileName || t.name,
                        url: t.url || '',
                        duration: t.duration || null,
                        size: t.size || 0
                    }
                })
            }
            currentIndex = data.currentIndex !== undefined ? data.currentIndex : currentIndex
            isBroadcasting = data.isBroadcasting || false
            playlistLoaded = true

            if (data.musicFolderLocal) {
                musicFolderLocal = data.musicFolderLocal
            }

            if (data.currentTrack) {
                currentTrack = data.currentTrack
                totalDuration = currentTrack.duration || 180
            }

            if (data.cast && data.cast.active) {
                isCasting = true
                castActive = data.cast
                castPaused = data.cast.status === 'paused'
                castIsLive = !!data.cast.live
                castIsProgressive = !!data.cast.transcoding
            } else if (!data.isCasting) {
                isCasting = false
                castActive = null
                castPaused = false
                castIsLive = false
            castIsProgressive = false
            }
            if (pendingCastSeek && data.cast && !data.cast.caching && !data.cast.transcoding) {
                const pending = pendingCastSeek
                pendingCastSeek = null
                const pendingDuration = Math.min(pending.duration || 180, totalDuration || pending.duration || 180)
                seekCastAudio(pending.target, pendingDuration, pending.trackName)
            }
            if (typeof data.castQueueRevision === 'number' && data.castQueueRevision !== castQueueRevision) {
                loadCastQueue()
            }

            if (isBroadcasting && currentTrack && !isInitialized && !isUserDisconnect) {
                var statusRes = await fetch(getServerBase() + '/~/api/music/status', { credentials: 'include', cache: 'no-store' })
                var statusData = await statusRes.json()
                lastStatusElapsed = Number(statusData.elapsed) || 0
                lastStatusAt = Date.now()
                var elapsed = statusData.elapsed || 0
                var startPos = Math.min(elapsed, totalDuration - 0.5)
                var fileUrl = currentTrack.url || ''

                if (window._musicSyncTimer) {
                    clearTimeout(window._musicSyncTimer)
                    window._musicSyncTimer = null
                }

                stopAudio()

                scheduleSyncPlay({
                    url: fileUrl,
                    position: startPos,
                    duration: totalDuration,
                    trackName: currentTrack.name,
                    scheduledTime: Date.now() + (statusData.syncDelay || 20)
                })

                isBroadcasting = true
                isInitialized = true
                broadcastStartTime = statusData.startTime || Date.now()
                updateStatus(isCasting ? ('Casting: ' + currentTrack.name) : currentTrack.name, isCasting ? 'cast' : 'playing')
            }

            if (globalRenderCallback) globalRenderCallback()

            if (ws && ws.readyState === 1 && !isUserDisconnect) {
                ws.send(JSON.stringify({ type: 'syncRequest' }))
            }

        } catch (e) {
            if (!silent) showToast('Failed to load playlist', 2000)
        } finally {
            isLoadingPlaylist = false
        }
    }

    function startLatencyDisplayTicker() {
        if (latencyDisplayInterval) return
        latencyDisplayInterval = setInterval(() => {
            if (hasValidLatencyData && perceivedLatency < 10 && globalRenderCallback) {
                globalRenderCallback()
            }
        }, 500)
    }

    function stopLatencyDisplayTicker() {
        if (latencyDisplayInterval) {
            clearInterval(latencyDisplayInterval)
            latencyDisplayInterval = null
        }
    }

    function renderSignalBars() {
        var bars = signalBars || 0
        var latency = stationToPageLatency > 0 ? stationToPageLatency : perceivedLatency
        var latencyDetail = 'Station→page: ' + Math.round(stationToPageLatency) + 'ms'
        if (playbackLagMs > 50) latencyDetail += ' · Playback lag: ' + Math.round(playbackLagMs) + 'ms'
        if (isCasting) {
            latencyDetail += ' · Cast→station: ' + Math.round(castSourceToStationLatency) + 'ms' +
                ' · Total: ' + Math.round(totalLatency) + 'ms'
            if (castActive && castActive.preview) {
                latencyDetail += ' · Preview: ' + Math.round(castActive.duration || 0) + 's'
            }
        }
        latencyDetail += isAudioOwner ? ' · Audio: this tab' : ' · Audio: another tab'
        
        var displayText
        if (!hasValidLatencyData) {
            displayText = '±--'
        } else if (latency < 10) {
            latencyDisplayTick = (latencyDisplayTick + 1) % 2
            displayText = latencyDisplayTick === 0 ? '±0' : '±5'
        } else {
            displayText = '±' + Math.round(latency)
        }
        
        var barClass = 'music-signal-bars'
        if (bars <= 1) barClass += ' poor'
        if (bars === 0) barClass += ' offline'
        
        return h('div', { 
            className: 'music-signal-wrapper',
            title: hasValidLatencyData ? latencyDetail : 'Waiting for status measurement...'
        }, [
            h('span', { className: 'music-signal-label' }, displayText + 'ms'),
            h('div', { className: barClass }, [
                h('span', { className: 'signal-bar' + (bars >= 1 ? ' active' : '') }),
                h('span', { className: 'signal-bar' + (bars >= 2 ? ' active' : '') }),
                h('span', { className: 'signal-bar' + (bars >= 3 ? ' active' : '') }),
                h('span', { className: 'signal-bar' + (bars >= 4 ? ' active' : '') })
            ])
        ])
    }

    function MusicBroadcastPanel(props) {
        var onClose = props.onClose
        var statusTextRef = useRef(null)
        var panelRef = useRef(null)
        var resizeDragRef = useRef(null)
        var playlistListRef = useRef(null)

        var _playlist = useState(cachedPlaylist)
        var playlistState = _playlist[0]
        var setPlaylist = _playlist[1]

        var _isBroadcasting = useState(isBroadcasting)
        var isBroadcastingState = _isBroadcasting[0]
        var setIsBroadcasting = _isBroadcasting[1]

        var _isCasting = useState(isCasting)
        var isCastingState = _isCasting[0]
        var setIsCasting = _isCasting[1]

        var _castQueue = useState(castQueue)
        var castQueueState = _castQueue[0]
        var setCastQueue = _castQueue[1]
        var castDisplayQueue = castQueueState.slice(-CAST_QUEUE_DISPLAY_MAX).map(function(t, idx) {
            return Object.assign({}, t, { _queueIndex: idx })
        }).reverse()
        var castQueueTailKey = castQueueState.length ? (castQueueState[castQueueState.length - 1].key || '') : ''

        var _currentTrack = useState(currentTrack)
        var currentTrackState = _currentTrack[0]
        var setCurrentTrack = _currentTrack[1]

        var _currentIndex = useState(currentIndex)
        var currentIndexState = _currentIndex[0]
        var setCurrentIndex = _currentIndex[1]

        var _statusMsg = useState(statusMessage)
        var statusMsg = _statusMsg[0]
        var setStatusMsg = _statusMsg[1]

        var _statusType = useState(statusType)
        var statusTypeState = _statusType[0]
        var setStatusType = _statusType[1]

        var _keepAlive = useState(keepAlive)
        var keepAliveState = _keepAlive[0]
        var setKeepAliveState = _keepAlive[1]

        var _signalBars = useState(signalBars)
        var signalBarsState = _signalBars[0]
        var setSignalBars = _signalBars[1]

        var _playlistLoaded = useState(playlistLoaded)
        var playlistLoadedState = _playlistLoaded[0]
        var setPlaylistLoaded = _playlistLoaded[1]

        var _isLoading = useState(isLoadingPlaylist)
        var isLoadingState = _isLoading[0]
        var setIsLoading = _isLoading[1]

        var _isScheduled = useState(isScheduledPlay)
        var isScheduledState = _isScheduled[0]
        var setIsScheduled = _isScheduled[1]

        var _remainingTime = useState(remainingTime)
        var remainingTimeState = _remainingTime[0]
        var setRemainingTime = _remainingTime[1]

        var _renderTick = useState(0)
        var renderTickState = _renderTick[0]
        var setRenderTick = _renderTick[1]

        var _compact = useState(isPanelCompact())
        var isCompactState = _compact[0]
        var setIsCompact = _compact[1]

        var displayPlaylist = playlistState.map(function(t, idx) {
            return {
                id: t.id || t.name || String(idx),
                name: t.name || 'Unknown',
                fileName: t.fileName || t.name,
                url: t.url || '',
                duration: t.duration || null,
                index: idx,
                isCurrent: idx === currentIndexState,
                isPlaying: idx === currentIndexState && isBroadcastingState
            }
        }).reverse()

        useEffect(function() {
            globalRenderCallback = function() {
                renderTick++
                setPlaylist(cachedPlaylist)
                setIsBroadcasting(isBroadcasting)
                setIsCasting(isCasting)
                setCastQueue(castQueue)
                setCurrentTrack(currentTrack)
                setCurrentIndex(currentIndex)
                setStatusMsg(statusMessage)
                setStatusType(statusType)
                setKeepAliveState(keepAlive)
                setSignalBars(signalBars)
                setPlaylistLoaded(playlistLoaded)
                setIsLoading(isLoadingPlaylist)
                setIsScheduled(isScheduledPlay)
                setRemainingTime(remainingTime)
                setRenderTick(renderTick)
            }
            return function() { globalRenderCallback = null }
        }, [])

        useEffect(function() {
            var list = playlistListRef.current
            if (!list) return
            var active = list.querySelector('.music-playlist-item.playing') ||
                list.querySelector('.music-playlist-item.current')
            if (!active) return
            var top = active.offsetTop - list.offsetTop
            if (top < list.scrollTop || top + active.offsetHeight > list.scrollTop + list.clientHeight) {
                list.scrollTop = Math.max(0, top - 8)
            }
        }, [isCastingState, castQueueTailKey, currentIndexState])

        useEffect(function() {
            if (statusTextRef.current) {
                var el = statusTextRef.current
                var parent = el.parentElement
                if (parent && el.scrollWidth > parent.clientWidth) {
                    el.classList.add('scrolling')
                } else if (el) {
                    el.classList.remove('scrolling')
                }
            }
        }, [statusMsg])

        useEffect(function() {
            keepAlive = getKeepAlive()
            initTabCoordination()
            document.addEventListener('pointerdown', onAudioGesture, true)
            document.addEventListener('touchend', onAudioGesture, true)
            if (keepAlive) {
                isUserDisconnect = false
                setTimeout(connect, 500)
                setTimeout(function() { loadPlaylist(false) }, 1000)
                startPlaylistRefresh()
                startPolling()
                startLatencyDisplayTicker()
                startPowerModeCheck()
                setupVisibilityDetection()
            }
            return function() {
                if (!keepAlive) {
                    isUserDisconnect = true
                    disconnectAll()
                }
                stopTabCoordination()
                stopPlaylistRefresh()
                stopPolling()
                stopStatusPoller()
                stopCountdown()
                stopLatencyDisplayTicker()
                stopPowerModeCheck()
                stopAudio()
                document.removeEventListener('pointerdown', onAudioGesture, true)
                document.removeEventListener('touchend', onAudioGesture, true)
                document.removeEventListener('visibilitychange', onVisibilityChange)
            }
        }, [])

        // ===== 面板尺寸套用與視窗變化 =====
        useEffect(function() {
            applyPanelSizes()
            function syncOverlayZ() {
                var overlay = document.querySelector('.music-overlay')
                if (overlay) overlay.style.setProperty('z-index', String(getOverlayZIndex()), 'important')
            }
            syncOverlayZ()
            function onViewportChange() {
                applyPanelSizes()
                setIsCompact(isPanelCompact())
                syncOverlayZ()
            }
            window.addEventListener('resize', onViewportChange)
            window.addEventListener('orientationchange', onViewportChange)
            if (window.visualViewport) {
                window.visualViewport.addEventListener('resize', onViewportChange)
            }
            return function() {
                window.removeEventListener('resize', onViewportChange)
                window.removeEventListener('orientationchange', onViewportChange)
                if (window.visualViewport) {
                    window.visualViewport.removeEventListener('resize', onViewportChange)
                }
                document.body.classList.remove('music-panel-resizing')
            }
        }, [])

        // ===== 標題隨面板寬度縮字，避免 "Music Radio" 換行 =====
        useEffect(function() {
            var panel = panelRef.current
            if (!panel) return
            function applyTitleScale() {
                var w = panel.getBoundingClientRect().width
                panel.classList.toggle('music-panel-narrow', w < 360)
                panel.classList.toggle('music-panel-very-narrow', w < 315)
            }
            applyTitleScale()
            var ro = null
            if (window.ResizeObserver) {
                ro = new ResizeObserver(applyTitleScale)
                ro.observe(panel)
            }
            window.addEventListener('resize', applyTitleScale)
            return function() {
                if (ro) ro.disconnect()
                window.removeEventListener('resize', applyTitleScale)
            }
        }, [])

        // ===== 拖拽調整面板尺寸（橫屏拖左緣寬度 / 竪屏拖上緣高度）=====
        function handleResizeStart(e) {
            if (e.button > 0) return
            var panel = panelRef.current
            if (!panel) return
            var compact = isPanelCompact()
            if (compact) return
            var rect = panel.getBoundingClientRect()
            resizeDragRef.current = {
                compact: compact,
                startX: e.clientX,
                startY: e.clientY,
                startSize: compact ? rect.height : rect.width,
                vw: window.innerWidth,
                vh: window.innerHeight,
                lastSize: compact ? rect.height : rect.width,
                moved: false
            }
            e.preventDefault()
            e.stopPropagation()
            try { e.currentTarget.setPointerCapture(e.pointerId) } catch (err) {}
            document.body.classList.add('music-panel-resizing')
        }

        function handleResizeMove(e) {
            var d = resizeDragRef.current
            if (!d) return
            var dx = e.clientX - d.startX
            var dy = e.clientY - d.startY
            if (!d.moved) {
                if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return
                d.moved = true
            }
            e.preventDefault()
            if (d.compact) {
                // 面板貼底，上緣往上拖變高
                d.lastSize = clampPanelHeight(d.startSize - dy, d.vh)
                document.body.style.setProperty('--music-panel-height', d.lastSize + 'px')
            } else {
                // 面板貼右，左緣往左拖變寬
                d.lastSize = clampPanelWidth(d.startSize - dx, d.vw)
                document.body.style.setProperty('--music-panel-width', d.lastSize + 'px')
            }
        }

        function handleResizeEnd(e) {
            var d = resizeDragRef.current
            if (!d) return
            resizeDragRef.current = null
            try { e.currentTarget.releasePointerCapture(e.pointerId) } catch (err) {}
            document.body.classList.remove('music-panel-resizing')
            if (!d.moved) return
            if (d.compact) {
                savePanelHeight(d.lastSize)
            } else {
                savePanelWidth(d.lastSize)
            }
        }

        function handleRefreshPlaylist() {
            setIsLoading(true)
            loadPlaylist(false)
            setTimeout(function() { setIsLoading(false) }, 500)
        }

        // ===== Broadcast 切换：只影响本机，不动全网，插播期间同样可用 =====
        function handleToggleBroadcast(e) {
            if (e && e.stopPropagation) e.stopPropagation()
            var next = !keepAlive
            if (next) unlockAudio()
            setKeepAlive(next)
            setKeepAliveState(next)
        }

        return h('div', { className: 'music-panel', ref: panelRef }, [
            h('div', { className: 'music-panel-header' }, [
                h('div', { className: 'music-panel-title' }, [
                    h('span', {}, '\uFE0EⓇ Music Radio'),
                    h('span', {
                        className: 'music-status ' + (keepAliveState && ((ws && ws.readyState === 1) || eventConnected) ? 'online' : 'offline')
                    }, [
                        h('span', { className: 'music-status-dot' },
                            keepAliveState && ((ws && ws.readyState === 1) || eventConnected) ? '\uFE0E●' : '\uFE0E○'
                        ),
                        h('span', { className: 'music-status-label' },
                            keepAliveState && ((ws && ws.readyState === 1) || eventConnected) ? 'Online' : 'Offline'
                        )
                    ]),
                    keepAliveState && ((ws && ws.readyState === 1) || eventConnected) ? renderSignalBars() : null
                ]),
                h('span', {
                    className: 'music-exciter-slot',
                    'data-hfs-exciter-slot': 'broadcast',
                    style: { display: 'contents' }
                }),
                h('span', {
                    className: 'music-3d-slot',
                    'data-hfs3d-slot': 'broadcast',
                    style: { display: 'contents' }
                }),
                h('button', { className: 'music-close-btn', onClick: onClose }, '\uFE0E✕')
            ]),

            h('div', { className: 'music-status-display' }, [
                h('div', { className: 'music-status-left' }, [
                    h('span', {
                        className: 'music-status-icon' + (statusTypeState === 'playing' || statusTypeState === 'scheduled' || statusTypeState === 'cast' ? ' pulse' : '')
                    }, isCastingState ? '\uFE0E₪' : (isScheduledState ? '\uFE0E⏳' : (isBroadcastingState ? '▶\uFE0E' : '\uFE0E○'))),
                    h('div', { className: 'music-status-text-wrapper' }, [
                        h('span', {
                            className: 'music-status-text' + (statusTypeState === 'cast' ? ' cast' : ''),
                            ref: statusTextRef,
                            title: statusMsg,
                            'data-text': statusMsg
                        }, statusMsg)
                    ])
                ]),
                h('div', { className: 'music-controls-group' }, [
                    h('label', {
                        className: 'music-toggle-label' + (keepAliveState ? ' active' : '') + (isCastingState ? ' broadcast-release' : ''),
                        title: isCastingState
                            ? 'Disconnect this page only; the DLNA cast keeps running on the server'
                            : (keepAliveState ? 'Disconnect this page from the broadcast' : 'Connect this page to the broadcast'),
                        onClick: function(e) { e.stopPropagation() }
                    }, [
                        h('input', {
                            type: 'checkbox',
                            checked: keepAliveState,
                            onChange: handleToggleBroadcast
                        }),
                        h('span', { className: 'toggle-dot' }),
                        h('span', { className: 'toggle-label-text' }, keepAliveState ? 'ONLINE' : 'OFFLINE')
                    ])
                ])
            ]),

            h('div', { className: 'music-playlist-section' }, [
                h('div', { className: 'music-playlist-header' }, [
                    h('span', {}, isCastingState ? ('Cast Queue (' + castDisplayQueue.length + ')') : ('Playlist (' + displayPlaylist.length + ' tracks)')),
                    h('div', { className: 'music-playlist-header-right' }, [
                        isBroadcastingState && remainingTimeState > 0 && !castIsLive && !castIsProgressive ? h('span', {
                            className: 'music-countdown'
                        }, '\uFE0E⏱ ' + formatTime(remainingTimeState)) : null,
                        isBroadcastingState ? h('span', {
                            className: 'music-live-badge'
                        }, '\uFE0E● LIVE') : null,
                        h('button', {
                            className: 'music-refresh-btn',
                            onClick: handleRefreshPlaylist,
                            disabled: isLoadingState || !keepAliveState,
                            title: isLoadingState ? 'Loading...' : (!keepAliveState ? 'Enable Online to refresh' : 'Refresh playlist')
                        }, isLoadingState ? '\uFE0E⟳' : '\uFE0E↻')
                    ])
                ]),
                h('div', { className: 'music-playlist-list', ref: playlistListRef },
                    isCastingState ? (
                        castDisplayQueue.length === 0
                            ? h('div', { className: 'music-playlist-empty' },
                                castActive && castActive.title ? ('Casting: ' + castActive.title) : 'Waiting for casted tracks...')
                            : castDisplayQueue.map(function(track, index) {
                                var castStatus = track.status || 'queued'
                                var castPlaying = castStatus === 'playing'
                                var castNext = castStatus === 'next'
                                var castIcon = castPlaying ? '▶\uFE0E' : (castNext ? '\uFE0E⏭' : (castStatus === 'played' ? '\uFE0E✓' : (castStatus === 'failed' ? '\uFE0E✕' : '\uFE0E·')))
                                var castName = (track.title || 'Unknown') + (track.artist ? (' · ' + track.artist) : '')
                                var castDuration = track.duration ? formatDuration(track.duration) : '--:--'
                                return h('div', {
                                    key: track.key || ('cast-' + index),
                                    className: 'music-playlist-item' + (castPlaying ? ' current playing' : '') + (castNext ? ' next' : ''),
                                    title: castName
                                }, [
                                    h('span', { className: 'music-playlist-status' }, castIcon),
                                    h('span', { className: 'music-playlist-index' }, String((track._queueIndex != null ? track._queueIndex : index) + 1).padStart(2, '0')),
                                    h('span', { className: 'music-playlist-name' }, castName),
                                    h('span', { className: 'music-playlist-duration' }, castDuration)
                                ])
                            })
                    ) :
                    (!playlistLoadedState ? h('div', { className: 'music-playlist-empty' }, 'Loading...') :
                    displayPlaylist.length === 0 ? h('div', { className: 'music-playlist-empty' }, [
                        'No music files found.',
                        h('br'),
                        'Add music library path in plugin settings.'
                    ]) :
                    displayPlaylist.map(function(track, index) {
                        var isCurrent = track.isCurrent
                        var isPlayingNow = track.isPlaying
                        var durationDisplay = track.duration ? formatDuration(track.duration) : '--:--'
                        return h('div', {
                            key: track.id || index,
                            className: 'music-playlist-item' + (isCurrent ? ' current' : '') + (isPlayingNow ? ' playing' : '')
                        }, [
                            h('span', { className: 'music-playlist-status' },
                                isPlayingNow ? '▶\uFE0E' : (isCurrent ? '\uFE0E▌' : '')
                            ),
                            h('span', { className: 'music-playlist-index' }, String((track.index != null ? track.index : index) + 1).padStart(2, '0')),
                            h('span', { className: 'music-playlist-name' }, track.name || 'Unknown'),
                            h('span', { className: 'music-playlist-duration' }, durationDisplay)
                        ])
                    }))
                )
            ]),

            // ===== 拖拽調整尺寸手柄（橫屏：左緣拖寬；竪屏：上緣拖高）=====
            h('div', {
                className: 'music-panel-resizer',
                role: 'separator',
                'aria-orientation': isCompactState ? 'horizontal' : 'vertical',
                title: isCompactState ? 'Drag to resize height' : 'Drag to resize width',
                onPointerDown: handleResizeStart,
                onPointerMove: handleResizeMove,
                onPointerUp: handleResizeEnd,
                onPointerCancel: handleResizeEnd
            },
                h('span', { className: 'music-panel-resizer-grip', 'aria-hidden': 'true' })
            )
        ])
    }

    function MusicBroadcastApp() {
        var _show = useState(loadPanelShow)
        var show = _show[0]
        var setShow = _show[1]
        var mountRef = useRef(null)

        useEffect(function() {
            function close() {
                setShow(false)
            }
            function toggle() {
                // Music 與 Notes 共用右側區域：只允許其中一個展開。
                window.dispatchEvent(new CustomEvent('close-notes'))
                setShow(function(prev) { return !prev })
            }
            function onNotesToggle() {
                setTimeout(function() {
                    if (document.body.classList.contains('note-panel-open')) setShow(false)
                }, 150)
            }
            window.addEventListener('toggle-music', toggle)
            window.addEventListener('close-music', close)
            window.addEventListener('toggle-notes', onNotesToggle)
            return function() {
                window.removeEventListener('toggle-music', toggle)
                window.removeEventListener('close-music', close)
                window.removeEventListener('toggle-notes', onNotesToggle)
            }
        }, [])

        // ===== 面板開關狀態持久化：刷新後恢復上次是開還是關 =====
        useEffect(function() {
            savePanelShow(show)
            if (show) window.dispatchEvent(new CustomEvent('close-notes'))
        }, [show])

        // ===== 切割頁面：面板打開時主界面讓位（參考 Notes）=====
        // 由常駐的 App 管理 body class：面板容器是手動移除的，
        // 若掛在面板內部，關閉時 component 不會 unmount，class 會留在 body 上。
        useEffect(function() {
            document.body.classList.toggle('music-panel-layout', show)
            document.body.classList.toggle('music-panel-open', show)
            return function() {
                document.body.classList.remove('music-panel-layout', 'music-panel-open', 'music-panel-resizing')
            }
        }, [show])

        useEffect(function() {
            if (mountRef.current && mountRef.current.parentNode) {
                document.body.removeChild(mountRef.current)
                mountRef.current = null
            }
            if (!show) return

            var container = document.createElement('div')
            container.className = 'music-overlay'
            container.style.cssText = 'position:fixed !important;top:0 !important;left:0 !important;width:100% !important;height:100% !important;z-index:' + getOverlayZIndex() + ' !important;pointer-events:none !important;overflow:hidden !important;margin:0 !important;padding:0 !important;background:transparent !important;'
            document.body.appendChild(container)
            mountRef.current = container

            try {
                var element = h(MusicBroadcastPanel, { onClose: function() { setShow(false) } })
                if (HFS.ReactDOM && HFS.ReactDOM.render) {
                    HFS.ReactDOM.render(element, container)
                } else if (HFS.React && HFS.React.render) {
                    HFS.React.render(element, container)
                }
            } catch (e) {}

            return function() {
                if (mountRef.current && mountRef.current.parentNode) {
                    document.body.removeChild(mountRef.current)
                }
                mountRef.current = null
            }
        }, [show])

        return null
    }

    keepAlive = getKeepAlive()
    try {
        if (keepAlive && localStorage.getItem(MUSIC_PLAYER_STATE_KEY) === '1') {
            keepAlive = false
            localStorage.setItem('music-keep-alive', 'false')
        }
    } catch (e) {}

    if (keepAlive) {
        isUserDisconnect = false
        setTimeout(connect, 500)
        setTimeout(function() { loadPlaylist(false) }, 1000)
        startPlaylistRefresh()
        startPolling()
        startPowerModeCheck()
        setupVisibilityDetection()
    }

    HFS.onEvent('appendMenuBar', function() {
        return h('button', {
            className: 'menu-bar-music-btn',
            onClick: function() {
                window.dispatchEvent(new CustomEvent('toggle-music'))
            },
            title: 'Music Radio'
        }, [
            h('span', { 'aria-hidden': 'true' }, '\uFE0EⓇ'),
            h('span', { className: 'btn-label' }, 'Radio')
        ])
    })

    HFS.onEvent('footer', function() {
        return h(MusicBroadcastApp)
    })

    armAudioUnlock()

    if (keepAlive) {
        setTimeout(connect, 1000)
        setTimeout(function() { loadPlaylist(false) }, 1500)
    }
}
