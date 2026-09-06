'use strict'

{
    const { useState, useEffect, useRef } = HFS.React
    const h = HFS.h

    const WS_PORT = 8123
    const myId = Date.now() + '-' + Math.random().toString(36).slice(2)
    
    const PLAYLIST_REFRESH_INTERVAL = 30000  // 从10秒改为30秒，降低资源消耗
    const SYNC_POLL_INTERVAL = 2000

    let ws = null
    let isConnecting = false
    let isManualClose = false
    let reconnectTimeoutId = null
    let keepAlive = false
    let globalRenderCallback = null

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
    let serverBaseUrl = ''
    let isScheduledPlay = false
    let pendingSyncPlay = null
    let trackSwitchTimer = null
    let isUserDisconnect = false
    let isAudioPlayCalled = false
    let isWaitingForNext = false
    let pollTimer = null
    let isPollingSync = false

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
        if (value) {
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

    function getNetworkTime() {
        const now = Date.now()
        if (lastNtpDriftTime > 0) {
            const elapsed = (now - lastNtpDriftTime) / 1000
            return now + ntpTimeOffset + (ntpDriftRate * elapsed)
        }
        return now + ntpTimeOffset
    }

    // ===== 记录听感时差 =====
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
        
        if (audioElement) {
            // 检查音频是否暂停但应该播放
            if (audioElement.paused && isPlaying) {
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
            var res = await fetch(url, { credentials: 'include' })
            if (!res.ok) return
            var data = await res.json()
            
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
            if (keepAlive && ws && ws.readyState === 1) {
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
            const url = getServerBase() + '/~/api/music/status'
            const res = await fetch(url, { credentials: 'include' })
            if (!res.ok) { isPollingSync = false; return }
            const data = await res.json()
            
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
            const serverDuration = serverTrack.duration || 180
            const serverFileUrl = serverTrack.url || ''
            
            const currentTrackName = currentTrack ? currentTrack.name : ''
            const isTrackChanged = currentTrackName !== serverTrackName
            
            if (isTrackChanged) {
                currentTrack = serverTrack
                totalDuration = serverDuration
                stopAudio()
                isWaitingForNext = false
                resetMeasurementState()
                
                const elapsed = data.elapsed || 0
                const targetPos = Math.min(elapsed, serverDuration - 0.5)
                
                const success = playAudioWithSync(serverFileUrl, targetPos, serverDuration, serverTrackName)
                if (success) {
                    isBroadcasting = true
                    isInitialized = true
                    broadcastStartTime = Date.now()
                    updateStatus(serverTrackName, 'playing')
                    startCountdown(serverDuration - targetPos)
                }
                if (globalRenderCallback) globalRenderCallback()
                isPollingSync = false
                return
            }
            
            if (audioElement && isPlaying && audioElement.duration > 0) {
                const remaining = Math.max(0, Math.floor(audioElement.duration - (audioElement.currentTime || 0)))
                if (remaining !== remainingTime) {
                    remainingTime = remaining
                    if (globalRenderCallback) globalRenderCallback()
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
        audioElement.preload = 'auto'
        audioElement.volume = 0.8
        audioElement.crossOrigin = 'anonymous'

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
        if (audioElement && isPlaying && audioElement.duration > 0) {
            const remaining = Math.max(0, Math.floor(audioElement.duration - (audioElement.currentTime || 0)))
            if (remaining !== remainingTime) {
                remainingTime = remaining
                if (globalRenderCallback) globalRenderCallback()
            }
        }
    }

    function onCanPlay() {
        isAudioLoaded = true
        if (globalRenderCallback) globalRenderCallback()
    }

    function onLoadedMetadata() {
        if (audioElement && audioElement.duration > 0) {
            totalDuration = audioElement.duration
            if (globalRenderCallback) globalRenderCallback()
        }
    }

    function onPlaying() {
        isPlaying = true
        isAudioLoaded = true
        resetMeasurementState()
        if (audioElement && audioElement.duration > 0) {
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
        isPlaying = false
        isWaitingForNext = false
        stopCountdown()
        if (isBroadcasting && !isScheduledPlay && ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'syncRequest' }))
        }
        if (globalRenderCallback) globalRenderCallback()
    }

    function onError(e) {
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

    function playAudioWithSync(url, position, duration, trackName) {
        try {
            if (!url) return false

            const fullUrl = buildFullUrl(url)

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

            createAudioElement()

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
            const onReady = function() {
                if (readyCalled) return
                readyCalled = true
                audioElement.removeEventListener('loadedmetadata', onReady)
                audioElement.removeEventListener('canplay', onReady)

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
                        updateStatus(trackName, 'playing')
                        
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
                            updateStatus('Click to enable audio', 'idle')
                            document.addEventListener('click', resumeAudioOnInteraction, { once: true })
                        }
                        if (globalRenderCallback) globalRenderCallback()
                    })
                }
            }

            audioElement.addEventListener('loadedmetadata', onReady, { once: true })
            audioElement.addEventListener('canplay', onReady, { once: true })

            if (audioElement.readyState >= 2) {
                setTimeout(onReady, 100)
            }

            setTimeout(() => {
                if (!readyCalled && audioElement) {
                    onReady()
                }
            }, 5000)

            if (trackName) {
                if (!currentTrack) currentTrack = {}
                currentTrack.name = trackName
                currentTrack.duration = duration || 180
                updateStatus('⏳ Loading ' + trackName, 'idle')
            }

            isBroadcasting = true
            isInitialized = true
            if (globalRenderCallback) globalRenderCallback()
            return true
        } catch (e) {
            return false
        }
    }

    function resumeAudioOnInteraction() {
        document.removeEventListener('click', resumeAudioOnInteraction)
        if (audioElement && !isPlaying) {
            audioElement.play().then(() => {
                isPlaying = true
                isAudioLoaded = true
                resetMeasurementState()
                if (globalRenderCallback) globalRenderCallback()
            }).catch(() => {})
        }
    }

    function stopAudio() {
        if (audioElement) {
            try {
                audioElement.pause()
                audioElement.src = ''
                audioElement.load()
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
            playAudioWithSync(url, position, duration, trackName)
        }, delay)
        
        if (window._musicSyncTimer) {
            clearTimeout(window._musicSyncTimer)
        }
        window._musicSyncTimer = timerId
        
        updateStatus('⏳ ' + (trackName || 'Unknown') + ' (' + (delay/1000).toFixed(1) + 's)', 'playing')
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
            const wsUrl = 'ws://' + window.location.hostname + ':' + WS_PORT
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
                updateStatus('Connected - Syncing...', 'idle')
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

    function handleMessage(msg) {
        switch (msg.type) {
            case 'pong':
                if (globalRenderCallback) globalRenderCallback()
                break

            case 'sqInit':
                sqEnabled = msg.enabled || true
                sqPlaybackStartTime = msg.playbackStartTime || Date.now()
                sqTotalDuration = msg.totalDuration || 180
                sqSyncDelay = msg.syncDelay || 20
                totalDuration = sqTotalDuration
                isWaitingForNext = false
                resetMeasurementState()

                if (msg.track) {
                    currentTrack = msg.track
                    var fileUrl = msg.fileUrl || msg.track.url || ''

                    var now = getNetworkTime()
                    var elapsed = (now - sqPlaybackStartTime) / 1000
                    var targetPosition = elapsed % totalDuration

                    if (audioElement && isPlaying && currentTrack.name !== audioElement.src) {
                        stopAudio()
                    }

                    var scheduledTime = getNetworkTime() + sqSyncDelay

                    if (getNetworkTime() >= scheduledTime - 100) {
                        var success = playAudioWithSync(fileUrl, targetPosition, totalDuration, currentTrack.name)
                        if (success) {
                            isBroadcasting = true
                            isInitialized = true
                            broadcastStartTime = Date.now()
                            updateStatus(currentTrack.name, 'playing')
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
                }
                break

            case 'sqProgress':
                if (sqEnabled && isBroadcasting) {
                    sqPlaybackStartTime = msg.playbackStartTime
                    sqTotalDuration = msg.totalDuration || totalDuration
                    totalDuration = sqTotalDuration

                    var networkNow = getNetworkTime()
                    var elapsed = (networkNow - sqPlaybackStartTime) / 1000
                    var targetPosition = elapsed % sqTotalDuration

                    if (audioElement && isPlaying) {
                        var currentTime = audioElement.currentTime || 0
                        var diff = Math.abs(currentTime - targetPosition)
                        if (diff > 0.1 && targetPosition < sqTotalDuration) {
                            var seekTarget = Math.min(targetPosition, sqTotalDuration - 0.5)
                            if (seekTarget > 0 && seekTarget < sqTotalDuration) {
                                try { audioElement.currentTime = seekTarget } catch (e) {}
                            }
                        }
                        if (audioElement.paused && isPlaying) {
                            audioElement.play().catch(() => {})
                        }
                    }
                    if (globalRenderCallback) globalRenderCallback()
                }
                break

            case 'broadcastStart':
                isBroadcasting = true
                isWaitingForNext = false
                resetMeasurementState()
                if (msg.track) {
                    currentTrack = msg.track
                    totalDuration = msg.track.duration || 180
                    broadcastStartTime = msg.startTime || Date.now()
                    var fileUrl = msg.fileUrl || msg.track.url || ''

                    var elapsed = Math.floor((Date.now() - broadcastStartTime) / 1000)
                    var startPos = Math.min(elapsed, totalDuration - 0.5)

                    var scheduledTime = getNetworkTime() + (msg.syncDelay || 20)

                    if (window._musicSyncTimer) {
                        clearTimeout(window._musicSyncTimer)
                        window._musicSyncTimer = null
                    }

                    stopAudio()

                    if (getNetworkTime() >= scheduledTime - 100) {
                        var success = playAudioWithSync(fileUrl, startPos, totalDuration, msg.track.name)
                        if (success) {
                            isInitialized = true
                            updateStatus(msg.track.name, 'playing')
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
                isInitialized = false
                isScheduledPlay = false
                isWaitingForNext = false
                pendingSyncPlay = null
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

    async function loadPlaylist(silent) {
        if (!keepAlive || isLoadingPlaylist) return
        isLoadingPlaylist = true

        try {
            var url = getServerBase() + '/~/api/music/playlist'
            var res = await fetch(url, { credentials: 'include' })
            var data = await res.json()

            cachedPlaylist = data.tracks || []
            currentIndex = data.currentIndex || -1
            isBroadcasting = data.isBroadcasting || false
            playlistLoaded = true
            lastPlaylistUpdate = Date.now()

            if (data.musicFolderLocal) {
                musicFolderLocal = data.musicFolderLocal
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

            if (data.currentTrack) {
                currentTrack = data.currentTrack
                totalDuration = currentTrack.duration || 180
            }

            if (isBroadcasting && currentTrack && !isInitialized && !isUserDisconnect) {
                var statusRes = await fetch(getServerBase() + '/~/api/music/status', { credentials: 'include' })
                var statusData = await statusRes.json()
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
                broadcastStartTime = Date.now()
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
        var latency = perceivedLatency
        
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
            title: hasValidLatencyData ? '听感时差: ' + displayText + 'ms' : '等待测量数据...'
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

        var _playlist = useState(cachedPlaylist)
        var playlistState = _playlist[0]
        var setPlaylist = _playlist[1]

        var _isBroadcasting = useState(isBroadcasting)
        var isBroadcastingState = _isBroadcasting[0]
        var setIsBroadcasting = _isBroadcasting[1]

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
        })

        useEffect(function() {
            globalRenderCallback = function() {
                renderTick++
                setPlaylist(cachedPlaylist)
                setIsBroadcasting(isBroadcasting)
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
            if (keepAlive) {
                isUserDisconnect = false
                setTimeout(connect, 500)
                setTimeout(function() { loadPlaylist(false) }, 1000)
                startPlaylistRefresh()
                startPolling()
                startStatusPoller()
                startLatencyDisplayTicker()
                startPowerModeCheck()
                setupVisibilityDetection()
            }
            return function() {
                if (!keepAlive) {
                    isUserDisconnect = true
                    disconnectAll()
                }
                stopPlaylistRefresh()
                stopPolling()
                stopStatusPoller()
                stopCountdown()
                stopLatencyDisplayTicker()
                stopPowerModeCheck()
                stopAudio()
                document.removeEventListener('visibilitychange', onVisibilityChange)
            }
        }, [])

        function handleRefreshPlaylist() {
            setIsLoading(true)
            loadPlaylist(false)
            setTimeout(function() { setIsLoading(false) }, 500)
        }

        return h('div', { className: 'music-panel' }, [
            h('div', { className: 'music-panel-header' }, [
                h('div', { className: 'music-panel-title' }, [
                    h('span', {}, 'Ⓡ Music Radio'),
                    h('span', {
                        className: 'music-status ' + (keepAliveState && ws && ws.readyState === 1 ? 'online' : 'offline')
                    }, [
                        h('span', { className: 'music-status-dot' },
                            keepAliveState && ws && ws.readyState === 1 ? '●' : '○'
                        ),
                        h('span', { className: 'music-status-label' },
                            keepAliveState && ws && ws.readyState === 1 ? 'Online' : 'Offline'
                        )
                    ]),
                    keepAliveState && ws && ws.readyState === 1 ? renderSignalBars() : null
                ]),
                h('button', { className: 'music-close-btn', onClick: onClose }, '✕')
            ]),

            h('div', { className: 'music-status-display' }, [
                h('div', { className: 'music-status-left' }, [
                    h('span', {
                        className: 'music-status-icon' + (statusTypeState === 'playing' || statusTypeState === 'scheduled' ? ' pulse' : '')
                    }, isScheduledState ? '⏳' : (isBroadcastingState ? '▶' : '○')),
                    h('div', { className: 'music-status-text-wrapper' }, [
                        h('span', {
                            className: 'music-status-text',
                            ref: statusTextRef,
                            title: statusMsg,
                            'data-text': statusMsg
                        }, statusMsg)
                    ])
                ]),
                h('div', { className: 'music-controls-group' }, [
                    h('label', {
                        className: 'music-toggle-label' + (keepAliveState ? ' active' : ''),
                        onClick: function(e) { e.stopPropagation() }
                    }, [
                        h('input', {
                            type: 'checkbox',
                            checked: keepAliveState,
                            onChange: function(e) {
                                setKeepAlive(e.target.checked)
                                setKeepAliveState(e.target.checked)
                            }
                        }),
                        h('span', { className: 'toggle-dot' }),
                        h('span', { className: 'toggle-label-text' }, keepAliveState ? 'ONLINE' : 'OFFLINE')
                    ])
                ])
            ]),

            h('div', { className: 'music-playlist-section' }, [
                h('div', { className: 'music-playlist-header' }, [
                    h('span', {}, 'Playlist (' + displayPlaylist.length + ' tracks)'),
                    h('div', { className: 'music-playlist-header-right' }, [
                        isBroadcastingState && remainingTimeState > 0 ? h('span', {
                            className: 'music-countdown'
                        }, '⏱ ' + formatTime(remainingTimeState)) : null,
                        isBroadcastingState ? h('span', {
                            className: 'music-live-badge'
                        }, '● LIVE') : null,
                        h('button', {
                            className: 'music-refresh-btn',
                            onClick: handleRefreshPlaylist,
                            disabled: isLoadingState || !keepAliveState,
                            title: isLoadingState ? 'Loading...' : (!keepAliveState ? 'Enable Online to refresh' : 'Refresh playlist')
                        }, isLoadingState ? '⟳' : '↻')
                    ])
                ]),
                h('div', { className: 'music-playlist-list' },
                    !playlistLoadedState ? h('div', { className: 'music-playlist-empty' }, 'Loading...') :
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
                                isPlayingNow ? '▶' : (isCurrent ? '▌' : '')
                            ),
                            h('span', { className: 'music-playlist-index' }, String(index + 1).padStart(2, '0')),
                            h('span', { className: 'music-playlist-name' }, track.name || 'Unknown'),
                            h('span', { className: 'music-playlist-duration' }, durationDisplay)
                        ])
                    })
                )
            ])
        ])
    }

    function MusicBroadcastApp() {
        var _show = useState(false)
        var show = _show[0]
        var setShow = _show[1]
        var mountRef = useRef(null)

        useEffect(function() {
            function fn() {
                setShow(function(prev) { return !prev })
            }
            window.addEventListener('toggle-music', fn)
            return function() { window.removeEventListener('toggle-music', fn) }
        }, [])

        useEffect(function() {
            if (mountRef.current && mountRef.current.parentNode) {
                document.body.removeChild(mountRef.current)
                mountRef.current = null
            }
            if (!show) return

            var container = document.createElement('div')
            container.className = 'music-overlay'
            container.style.cssText = 'position:fixed !important;top:0 !important;left:0 !important;width:100% !important;height:100% !important;z-index:10 !important;pointer-events:none !important;overflow:hidden !important;margin:0 !important;padding:0 !important;background:transparent !important;'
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
            h('span', { 'aria-hidden': 'true' }, 'Ⓡ'),
            h('span', { className: 'btn-label' }, 'Radio')
        ])
    })

    HFS.onEvent('footer', function() {
        return h(MusicBroadcastApp)
    })

    if (keepAlive) {
        setTimeout(connect, 1000)
        setTimeout(function() { loadPlaylist(false) }, 1500)
    }
}