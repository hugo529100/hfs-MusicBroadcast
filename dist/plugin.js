// plugin.js - Music Broadcast System (Local Path Edition)
exports.version = '2.00'
exports.description = 'Music Broadcast System - Stream music from local folder'
exports.repo = 'Hug3O/MusicBroadcast'
exports.apiRequired = 8.87
exports.frontend_js = ['main.js']
exports.frontend_css = ['style.css']

exports.config = {
    musicFolderLocal: {
        type: 'real_path',
        label: 'Music Folder (Local Path)',
        folders: true,
        files: false,
        defaultValue: '',
        helperText: 'Select a folder containing music files on the server (e.g., C:/Music)',
        required: true
    },
    ffmpeg_path: {
        type: 'real_path',
        fileMask: 'ffmpeg*',
        defaultValue: '',
        label: "FFmpeg Path",
        helperText: "Path to ffmpeg executable. Leave empty to use system PATH.",
        xs: 8
    },
    wsPort: {
        type: 'number',
        defaultValue: 8123,
        label: 'Signal Port'
    },
    syncDelay: {
        type: 'number',
        defaultValue: 20,
        label: 'Audio Sync Delay (ms)'
    },
    debugMode: {
        type: 'boolean',
        defaultValue: false,
        label: 'Debug Mode'
    }
}

exports.init = async api => {
    const fsPromises = api.require('fs/promises')
    const fsSync = api.require('fs')
    const path = api.require('path')
    const net = api.require('net')
    const { getCurrentUsername } = api.require('./auth')
    const crypto = api.require('crypto')
    const { execFile } = api.require('child_process')
    const os = api.require('os')

    const { existsSync, mkdirSync, unlinkSync, readdirSync, statSync, createReadStream } = fsSync
    const fs = fsPromises

    const storage = api.storageDir
    const playlistFile = path.join(storage, 'music_playlist.json')
    const durationCacheFile = path.join(storage, 'duration_cache.json')

    try {
        mkdirSync(storage, { recursive: true })
    } catch (e) {}

    // ========== 获取配置 ==========
    const WS_PORT = api.getConfig('wsPort') || 8123
    const SYNC_DELAY = api.getConfig('syncDelay') || 20
    const DEBUG = api.getConfig('debugMode') !== false
    const FFMEG_PATH = api.getConfig('ffmpeg_path') || ''
    const MUSIC_LOCAL_PATH = api.getConfig('musicFolderLocal') || ''

    // 内置常量
    const SYNC_INTERVAL = 100
    const DEFAULT_DURATION = 180
    const ANALYSIS_INTERVAL = 30000

    // ========== Broadcast State ==========
    let isBroadcasting = false
    let currentTrack = null
    let currentIndex = 0
    let playlist = []
    let originalPlaylist = []
    let broadcastStartTime = null
    let wsClients = new Set()
    let isWsPortInUse = false
    let trackEndTimer = null
    let trackStartTime = 0
    let isSwitching = false
    let isScanningComplete = false
    
    let analysisQueue = []
    let isAnalyzing = false
    let analysisTimer = null

    let sqEnabled = true
    let sqPlaybackStartTime = 0
    let sqTotalDuration = DEFAULT_DURATION
    let sqBroadcastInterval = null

    // ========== 时长缓存 ==========
    let durationCache = {}

    // ========== 修改 loadDurationCache，增加路径验证 ==========
    async function loadDurationCache() {
        try {
            if (existsSync(durationCacheFile)) {
                const data = await fs.readFile(durationCacheFile, 'utf-8')
                const parsed = JSON.parse(data)
                
                // 检查缓存中的路径是否匹配
                if (parsed.musicLocalPath && parsed.musicLocalPath !== MUSIC_LOCAL_PATH) {
                    if (DEBUG) api.log('[Music] Duration cache path mismatch, clearing')
                    durationCache = {}
                    // 删除旧缓存文件
                    try {
                        unlinkSync(durationCacheFile)
                    } catch (e) {}
                    return
                }
                
                durationCache = parsed.cache || parsed  // 兼容旧格式
                if (DEBUG) api.log('[Music] Loaded ' + Object.keys(durationCache).length + ' cached durations')
            }
        } catch (e) {
            durationCache = {}
        }
    }

    // ========== 修改 saveDurationCache，保存路径信息 ==========
    async function saveDurationCache() {
        try {
            const data = {
                musicLocalPath: MUSIC_LOCAL_PATH,
                cache: durationCache,
                updatedAt: new Date().toISOString()
            }
            await fs.writeFile(durationCacheFile, JSON.stringify(data, null, 2))
        } catch (e) {}
    }

    function getCachedDuration(fileName) {
        const cacheKey = fileName + '|' + MUSIC_LOCAL_PATH
        return durationCache[cacheKey] || null
    }

    function setCachedDuration(fileName, duration) {
        const cacheKey = fileName + '|' + MUSIC_LOCAL_PATH
        durationCache[cacheKey] = duration
    }

    // ========== 查找 ffmpeg ==========
    let ffmpegPath = null

    function findFfmpeg() {
        if (FFMEG_PATH && existsSync(FFMEG_PATH)) {
            return FFMEG_PATH
        }
        try {
            const whichCmd = os.platform() === 'win32' ? 'where' : 'which'
            const result = require('child_process').execSync(whichCmd + ' ffmpeg', {
                encoding: 'utf8',
                stdio: ['pipe', 'pipe', 'pipe']
            })
            const foundPath = result.trim().split('\n')[0]
            if (foundPath && existsSync(foundPath)) {
                return foundPath
            }
        } catch (e) {}
        return null
    }

    // ========== 使用 ffmpeg 获取时长 ==========
    function getDurationWithFfmpeg(filePath) {
        return new Promise((resolve) => {
            if (!ffmpegPath || !existsSync(filePath)) {
                resolve(null)
                return
            }
            
            execFile(ffmpegPath, ['-i', filePath, '-f', 'null', '-'], (err, stdout, stderr) => {
                const output = stderr || ''
                const match = output.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2})\.(\d+)/)
                if (match) {
                    const hours = parseInt(match[1])
                    const minutes = parseInt(match[2])
                    const seconds = parseInt(match[3])
                    const totalSeconds = hours * 3600 + minutes * 60 + seconds
                    if (totalSeconds > 0) {
                        resolve(totalSeconds)
                        return
                    }
                }
                const altMatch = output.match(/Duration:\s*([\d.]+)/)
                if (altMatch) {
                    const duration = parseFloat(altMatch[1])
                    if (Number.isFinite(duration) && duration > 0) {
                        resolve(Math.round(duration))
                        return
                    }
                }
                resolve(null)
            })
        })
    }

    // ========== 分析单个文件 ==========
    async function analyzeTrack(fileName) {
        const cached = getCachedDuration(fileName)
        if (cached !== null) return cached

        if (!ffmpegPath || !MUSIC_LOCAL_PATH) {
            return DEFAULT_DURATION
        }

        // 直接在本地路径下查找文件
        let physicalPath = null
        const directPath = path.join(MUSIC_LOCAL_PATH, fileName)
        if (existsSync(directPath)) {
            physicalPath = directPath
        } else {
            // 递归扫描查找
            const allFiles = scanLocalFolderSync(MUSIC_LOCAL_PATH)
            for (const file of allFiles) {
                if (file.name === fileName) {
                    physicalPath = file.fullPath
                    break
                }
            }
        }

        if (physicalPath) {
            const duration = await getDurationWithFfmpeg(physicalPath)
            if (duration && duration > 0) {
                setCachedDuration(fileName, duration)
                await saveDurationCache()
                return duration
            }
        }

        return DEFAULT_DURATION
    }

    // ========== 直接扫描本地文件夹 ==========
    function scanLocalFolderSync(dirPath) {
        const results = []
        const extensions = ['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac']
        
        try {
            const items = readdirSync(dirPath, { withFileTypes: true })
            for (const item of items) {
                if (item.isDirectory()) {
                    const subResults = scanLocalFolderSync(path.join(dirPath, item.name))
                    results.push(...subResults)
                } else if (item.isFile()) {
                    const ext = path.extname(item.name).toLowerCase()
                    if (extensions.includes(ext)) {
                        const fullPath = path.join(dirPath, item.name)
                        const stat = statSync(fullPath)
                        results.push({
                            name: item.name,
                            fileName: item.name,
                            relativePath: item.name,
                            fullPath: fullPath,
                            size: stat.size || 0,
                            mtime: stat.mtimeMs || null
                        })
                    }
                }
            }
        } catch (e) {
            if (DEBUG) api.log('[Music] Scan local folder error: ' + e.message)
        }
        
        return results
    }

    // ========== 扫描音乐文件 ==========
    async function scanMusicFiles() {
        if (isScanningComplete && playlist.length > 0) {
            return playlist
        }

        if (!MUSIC_LOCAL_PATH || !existsSync(MUSIC_LOCAL_PATH)) {
            if (DEBUG) api.log('[Music] Music folder not configured or does not exist')
            return []
        }

        if (DEBUG) api.log('[Music] Scanning local folder: ' + MUSIC_LOCAL_PATH)
        const musicFiles = scanLocalFolderSync(MUSIC_LOCAL_PATH)
        if (DEBUG) api.log('[Music] Found ' + musicFiles.length + ' music files')
        isScanningComplete = true
        return musicFiles
    }

    // ========== 后台分析队列 ==========
    function startAnalysisQueue() {
        if (analysisTimer) {
            clearTimeout(analysisTimer)
            analysisTimer = null
        }
        processNextAnalysis()
    }

    function processNextAnalysis() {
        if (isAnalyzing) return
        
        let nextTrack = null
        for (const track of analysisQueue) {
            if (getCachedDuration(track.name) === null) {
                nextTrack = track
                break
            }
        }
        
        if (!nextTrack) {
            analysisQueue = []
            return
        }
        
        isAnalyzing = true
        analyzeTrack(nextTrack.name).then(duration => {
            isAnalyzing = false
            const idx = analysisQueue.indexOf(nextTrack)
            if (idx !== -1) analysisQueue.splice(idx, 1)
            broadcastPlaylistUpdate()
            
            if (currentTrack && currentTrack.name === nextTrack.name) {
                const newDuration = getCachedDuration(nextTrack.name)
                if (newDuration !== null && newDuration !== sqTotalDuration) {
                    sqTotalDuration = newDuration
                    if (trackEndTimer) {
                        clearTimeout(trackEndTimer)
                        trackEndTimer = null
                    }
                    const elapsed = (Date.now() - trackStartTime) / 1000
                    const remaining = Math.max(0, sqTotalDuration - elapsed)
                    trackEndTimer = setTimeout(() => {
                        trackEndTimer = null
                        if (isBroadcasting && !isSwitching) {
                            isSwitching = true
                            playNext()
                        }
                    }, remaining * 1000 + 500)
                }
            }
            
            analysisTimer = setTimeout(processNextAnalysis, ANALYSIS_INTERVAL)
        }).catch(() => {
            isAnalyzing = false
            const idx = analysisQueue.indexOf(nextTrack)
            if (idx !== -1) analysisQueue.splice(idx, 1)
            analysisTimer = setTimeout(processNextAnalysis, ANALYSIS_INTERVAL)
        })
    }

    // ========== Playlist Management ==========
    function shuffleArray(arr) {
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1))
            ;[arr[i], arr[j]] = [arr[j], arr[i]]
        }
        return arr
    }

    function getTrackHash(track) {
        if (!track) return ''
        const data = track.name + '-' + (track.size || '') + '-' + (track.mtime || '')
        return crypto.createHash('md5').update(data).digest('hex').substring(0, 8)
    }

    function getAudioUrl(fileName) {
        return '/~/plugins/music-broadcast/audio/' + encodeURIComponent(fileName)
    }

    function getDisplayTracks() {
        return playlist.map((t, idx) => ({
            id: getTrackHash(t),
            name: t.name,
            fileName: t.fileName || t.name,
            url: getAudioUrl(t.fileName || t.name),
            duration: getCachedDuration(t.name) || DEFAULT_DURATION,
            size: t.size || 0,
            index: idx,
            isCurrent: idx === currentIndex,
            isPlaying: idx === currentIndex && isBroadcasting
        }))
    }

    // ========== 修改 savePlaylist 函数，保存路径信息 ==========
    async function savePlaylist() {
        try {
            const playlistData = {
                musicLocalPath: MUSIC_LOCAL_PATH,
                tracks: originalPlaylist.map(t => ({
                    name: t.name,
                    fileName: t.fileName || t.name,
                    size: t.size || 0,
                    mtime: t.mtime || null
                })),
                currentIndex: currentIndex,
                updatedAt: new Date().toISOString()
            }
            await fs.writeFile(playlistFile, JSON.stringify(playlistData, null, 2))
        } catch (e) {}
    }

    // ========== 修改 refreshPlaylist 函数，增加路径验证 ==========
    async function refreshPlaylist() {
        if (DEBUG) api.log('[Music] Refreshing playlist...')

        // 检查当前路径是否与缓存中的路径匹配
        let cachedPath = null
        try {
            if (existsSync(playlistFile)) {
                const data = await fs.readFile(playlistFile, 'utf-8')
                const parsed = JSON.parse(data)
                cachedPath = parsed.musicLocalPath || null
            }
        } catch (e) {}

        // 如果路径不匹配，清空缓存
        if (cachedPath && cachedPath !== MUSIC_LOCAL_PATH) {
            if (DEBUG) api.log('[Music] Path mismatch, clearing caches')
            durationCache = {}
            try {
                if (existsSync(durationCacheFile)) {
                    unlinkSync(durationCacheFile)
                }
            } catch (e) {}
        }

        const tracks = await scanMusicFiles()
        originalPlaylist = tracks
        playlist = shuffleArray([...tracks])
        
        if (playlist.length > 0 && currentIndex < 0) currentIndex = 0
        if (currentIndex >= playlist.length) currentIndex = 0

        if (isBroadcasting && (!currentTrack || !playlist.find(t => t.name === currentTrack.name))) {
            stopBroadcast()
        }

        await savePlaylist()
        broadcastPlaylistUpdate()

        // 建立分析队列
        analysisQueue = []
        for (const track of playlist) {
            if (getCachedDuration(track.name) === null) {
                analysisQueue.push(track)
            }
        }
        
        if (analysisQueue.length > 0 && ffmpegPath) {
            startAnalysisQueue()
        }

        // 自动播放第一首歌
        if (playlist.length > 0 && !isBroadcasting) {
            setTimeout(() => {
                const firstTrack = playlist[currentIndex >= 0 && currentIndex < playlist.length ? currentIndex : 0]
                if (firstTrack) {
                    startBroadcast(firstTrack)
                }
            }, 500)
        }
        return playlist
    }

    // ========== Broadcast Control ==========
    function startBroadcast(track) {
        if (isBroadcasting) {
            stopBroadcast()
            setTimeout(() => doStartBroadcast(track), 300)
            return
        }
        doStartBroadcast(track)
    }

    function doStartBroadcast(track) {
        if (!track) return

        let duration = getCachedDuration(track.name) || DEFAULT_DURATION

        isBroadcasting = true
        isSwitching = false
        currentTrack = track
        broadcastStartTime = Date.now()
        trackStartTime = Date.now()
        sqPlaybackStartTime = Date.now()
        sqTotalDuration = duration

        const idx = playlist.indexOf(track)
        if (idx !== -1) currentIndex = idx

        if (DEBUG) api.log('[Music] Playing: ' + track.name + ' (' + sqTotalDuration + 's)')

        const trackInfo = {
            id: getTrackHash(track),
            name: track.name,
            fileName: track.fileName || track.name,
            url: getAudioUrl(track.fileName || track.name),
            duration: sqTotalDuration,
            size: track.size || 0
        }

        const startMsg = JSON.stringify({
            type: 'broadcastStart',
            track: trackInfo,
            fileUrl: trackInfo.url,
            startTime: broadcastStartTime,
            trackStartTime: trackStartTime,
            totalDuration: sqTotalDuration,
            syncDelay: SYNC_DELAY,
            musicFolderLocal: MUSIC_LOCAL_PATH,
            timestamp: Date.now()
        })

        for (const client of wsClients) {
            if (client.readyState === 1) {
                try { client.send(startMsg) } catch (e) {}
            }
        }

        startSQSync()

        if (trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        
        trackEndTimer = setTimeout(() => {
            trackEndTimer = null
            if (isBroadcasting && !isSwitching) {
                isSwitching = true
                playNext()
            }
        }, sqTotalDuration * 1000 + 500)

        broadcastPlaylistUpdate()
    }

    function stopBroadcast() {
        isBroadcasting = false
        if (trackEndTimer) { clearTimeout(trackEndTimer); trackEndTimer = null }
        stopSQSync()
        const endMsg = JSON.stringify({ type: 'broadcastEnd', timestamp: Date.now() })
        for (const client of wsClients) {
            if (client.readyState === 1) {
                try { client.send(endMsg) } catch (e) {}
            }
        }
        if (DEBUG) api.log('[Music] Broadcast stopped')
    }

    function playNext() {
        if (playlist.length === 0) {
            isSwitching = false
            return
        }

        let nextIndex = currentIndex + 1
        if (nextIndex >= playlist.length) nextIndex = 0

        if (nextIndex < playlist.length) {
            currentIndex = nextIndex
            const track = playlist[currentIndex]
            if (track) {
                const wasBroadcasting = isBroadcasting
                if (wasBroadcasting) stopBroadcast()
                setTimeout(() => {
                    isSwitching = false
                    doStartBroadcast(track)
                }, 300)
            } else {
                isSwitching = false
            }
        } else {
            isSwitching = false
        }
    }

    function playTrack(index) {
        if (index < 0 || index >= playlist.length) return
        currentIndex = index
        const track = playlist[index]
        if (track) {
            isSwitching = true
            stopBroadcast()
            setTimeout(() => {
                isSwitching = false
                doStartBroadcast(track)
            }, 300)
        }
    }

    // ========== SQ Sync ==========
    function startSQSync() {
        stopSQSync()
        sqEnabled = true
        sqPlaybackStartTime = Date.now()
        sqTotalDuration = currentTrack ? (getCachedDuration(currentTrack.name) || DEFAULT_DURATION) : DEFAULT_DURATION

        const trackInfo = {
            id: getTrackHash(currentTrack),
            name: currentTrack?.name || '',
            fileName: currentTrack?.fileName || '',
            url: currentTrack ? getAudioUrl(currentTrack.fileName || currentTrack.name) : '',
            duration: sqTotalDuration
        }

        const sqMsg = JSON.stringify({
            type: 'sqInit',
            enabled: sqEnabled,
            playbackStartTime: sqPlaybackStartTime,
            totalDuration: sqTotalDuration,
            serverTime: Date.now(),
            isPlaying: true,
            track: trackInfo,
            fileUrl: trackInfo.url,
            syncDelay: SYNC_DELAY,
            musicFolderLocal: MUSIC_LOCAL_PATH,
            trackStartTime: trackStartTime
        })

        for (const client of wsClients) {
            if (client.readyState === 1) {
                try { client.send(sqMsg) } catch (e) {}
            }
        }

        sqBroadcastInterval = setInterval(() => {
            if (!isBroadcasting || wsClients.size === 0) return
            const now = Date.now()
            const elapsed = (now - sqPlaybackStartTime) / 1000
            const currentPosition = elapsed % sqTotalDuration

            const progressMsg = JSON.stringify({
                type: 'sqProgress',
                playbackStartTime: sqPlaybackStartTime,
                totalDuration: sqTotalDuration,
                currentPosition: currentPosition,
                serverTime: now,
                isPlaying: true,
                syncDelay: SYNC_DELAY,
                trackStartTime: trackStartTime,
                remaining: sqTotalDuration - currentPosition
            })

            for (const client of wsClients) {
                if (client.readyState === 1) {
                    try { client.send(progressMsg) } catch (e) {}
                }
            }
        }, SYNC_INTERVAL)
    }

    function stopSQSync() {
        if (sqBroadcastInterval) {
            clearInterval(sqBroadcastInterval)
            sqBroadcastInterval = null
        }
    }

    // ========== WebSocket ==========
    function handleWebSocket(ws) {
        wsClients.add(ws)
        if (DEBUG) api.log('[Music] WebSocket connected: ' + wsClients.size + ' clients')

        if (isBroadcasting && currentTrack) {
            const trackInfo = {
                id: getTrackHash(currentTrack),
                name: currentTrack.name,
                fileName: currentTrack.fileName || currentTrack.name,
                url: getAudioUrl(currentTrack.fileName || currentTrack.name),
                duration: sqTotalDuration
            }
            const elapsed = Math.floor((Date.now() - broadcastStartTime) / 1000)
            const syncMsg = JSON.stringify({
                type: 'sqInit',
                enabled: sqEnabled,
                playbackStartTime: sqPlaybackStartTime,
                totalDuration: sqTotalDuration,
                serverTime: Date.now(),
                isPlaying: true,
                track: trackInfo,
                fileUrl: trackInfo.url,
                currentPosition: Math.min(elapsed, sqTotalDuration),
                syncDelay: SYNC_DELAY,
                musicFolderLocal: MUSIC_LOCAL_PATH,
                trackStartTime: trackStartTime
            })
            try { ws.send(syncMsg) } catch (e) {}
        }

        broadcastPlaylistUpdateToClient(ws)

        ws.on('message', function(data) {
            try {
                const msg = JSON.parse(data)
                if (msg.type === 'ping') {
                    ws.send(JSON.stringify({
                        type: 'pong',
                        timestamp: msg.timestamp || Date.now(),
                        serverTime: Date.now(),
                        syncDelay: SYNC_DELAY
                    }))
                } else if (msg.type === 'identify') {
                    ws.username = msg.username || 'Guest'
                    ws.clientId = msg.clientId || Date.now()
                } else if (msg.type === 'getPlaylist') {
                    broadcastPlaylistUpdateToClient(ws)
                }
            } catch (e) {}
        })

        ws.on('close', function() {
            wsClients.delete(ws)
        })
        ws.on('error', function() {
            wsClients.delete(ws)
        })
    }

    function broadcastPlaylistUpdate() {
        const displayTracks = getDisplayTracks()
        const msg = JSON.stringify({
            type: 'playlistUpdate',
            tracks: displayTracks,
            currentIndex: currentIndex,
            isBroadcasting: isBroadcasting,
            totalTracks: playlist.length,
            musicFolderLocal: MUSIC_LOCAL_PATH,
            timestamp: Date.now()
        })
        for (const client of wsClients) {
            if (client.readyState === 1) {
                try { client.send(msg) } catch (e) {}
            }
        }
    }

    function broadcastPlaylistUpdateToClient(ws) {
        const displayTracks = getDisplayTracks()
        const msg = JSON.stringify({
            type: 'playlistUpdate',
            tracks: displayTracks,
            currentIndex: currentIndex,
            isBroadcasting: isBroadcasting,
            totalTracks: playlist.length,
            musicFolderLocal: MUSIC_LOCAL_PATH,
            timestamp: Date.now()
        })
        try { ws.send(msg) } catch (e) {}
    }

    // ========== API Routes ==========
    async function handlePlaylist(ctx) {
        if (ctx.method === 'GET') {
            const displayTracks = getDisplayTracks()
            ctx.body = {
                tracks: displayTracks,
                currentIndex: currentIndex,
                isBroadcasting: isBroadcasting,
                currentTrack: currentTrack ? {
                    id: getTrackHash(currentTrack),
                    name: currentTrack.name,
                    fileName: currentTrack.fileName || currentTrack.name,
                    url: getAudioUrl(currentTrack.fileName || currentTrack.name),
                    duration: getCachedDuration(currentTrack.name) || DEFAULT_DURATION
                } : null,
                total: playlist.length,
                musicFolderLocal: MUSIC_LOCAL_PATH,
                syncDelay: SYNC_DELAY,
                serverTime: Date.now()
            }
            ctx.status = 200
            return
        }
        if (ctx.method === 'POST') {
            const username = getCurrentUsername(ctx)
            if (username !== 'admin') {
                ctx.status = 403
                ctx.body = { error: 'Admin required' }
                return
            }
            await refreshPlaylist()
            ctx.body = { success: true, count: playlist.length }
            ctx.status = 200
            return
        }
        ctx.status = 405
        ctx.body = { error: 'Method not allowed' }
    }

    async function handleBroadcastControl(ctx) {
        const username = getCurrentUsername(ctx)
        if (username !== 'admin') {
            ctx.status = 403
            ctx.body = { error: 'Admin required' }
            return
        }
        const body = ctx.request?.body || {}
        const action = body.action
        switch (action) {
            case 'start':
                if (body.trackIndex !== undefined && body.trackIndex >= 0 && body.trackIndex < playlist.length) {
                    playTrack(body.trackIndex)
                    ctx.body = { success: true, track: playlist[body.trackIndex].name }
                } else if (playlist.length > 0) {
                    playTrack(0)
                    ctx.body = { success: true, track: playlist[0].name }
                } else {
                    ctx.body = { error: 'No tracks available' }
                    ctx.status = 400
                }
                break
            case 'stop':
                stopBroadcast()
                currentIndex = -1
                broadcastPlaylistUpdate()
                ctx.body = { success: true }
                break
            case 'next':
                isSwitching = true
                playNext()
                broadcastPlaylistUpdate()
                ctx.body = { success: true }
                break
            case 'shuffle':
                playlist = shuffleArray([...originalPlaylist])
                currentIndex = 0
                stopBroadcast()
                savePlaylist()
                broadcastPlaylistUpdate()
                ctx.body = { success: true }
                break
            case 'refresh':
                await refreshPlaylist()
                ctx.body = { success: true, count: playlist.length }
                break
            default:
                ctx.status = 400
                ctx.body = { error: 'Unknown action' }
        }
        ctx.status = 200
    }

    async function handleStatus(ctx) {
        const trackInfo = currentTrack ? {
            id: getTrackHash(currentTrack),
            name: currentTrack.name,
            fileName: currentTrack.fileName || currentTrack.name,
            url: getAudioUrl(currentTrack.fileName || currentTrack.name),
            duration: getCachedDuration(currentTrack.name) || DEFAULT_DURATION
        } : null
        const elapsed = isBroadcasting && broadcastStartTime ?
            Math.floor((Date.now() - broadcastStartTime) / 1000) : 0
        ctx.body = {
            isBroadcasting: isBroadcasting,
            currentTrack: trackInfo,
            currentIndex: currentIndex,
            playlistSize: playlist.length,
            wsClients: wsClients.size,
            wsPort: WS_PORT,
            wsPortInUse: isWsPortInUse,
            syncDelay: SYNC_DELAY,
            startTime: broadcastStartTime,
            trackStartTime: trackStartTime,
            elapsed: elapsed,
            totalDuration: trackInfo ? trackInfo.duration : DEFAULT_DURATION,
            musicFolderLocal: MUSIC_LOCAL_PATH,
            serverTime: Date.now(),
            sqEnabled: sqEnabled,
            sqPlaybackStartTime: sqPlaybackStartTime,
            sqTotalDuration: sqTotalDuration,
            totalTracks: playlist.length
        }
        ctx.status = 200
    }

    // ========== 音频流 endpoint (支持 Range) ==========
    async function handleAudio(ctx) {
        const prefix = '/~/plugins/music-broadcast/audio/'
        if (!ctx.path.startsWith(prefix)) return

        const relative = decodeURIComponent(ctx.path.slice(prefix.length))
        
        if (!MUSIC_LOCAL_PATH || !existsSync(MUSIC_LOCAL_PATH)) {
            ctx.status = 404
            ctx.body = { error: 'Music folder not configured' }
            return
        }

        // 路径穿越防护
        const resolved = path.resolve(MUSIC_LOCAL_PATH, relative)
        if (!resolved.startsWith(path.resolve(MUSIC_LOCAL_PATH))) {
            ctx.status = 403
            ctx.body = { error: 'Forbidden' }
            return
        }

        if (!existsSync(resolved)) {
            ctx.status = 404
            ctx.body = { error: 'File not found' }
            return
        }

        const stat = await fs.stat(resolved)
        const size = stat.size
        
        // MIME 类型
        const ext = path.extname(resolved).toLowerCase()
        const mimeTypes = {
            '.mp3': 'audio/mpeg',
            '.wav': 'audio/wav',
            '.ogg': 'audio/ogg',
            '.flac': 'audio/flac',
            '.m4a': 'audio/mp4',
            '.aac': 'audio/aac'
        }
        ctx.type = mimeTypes[ext] || 'application/octet-stream'

        // Range 请求处理
        const range = ctx.headers.range
        if (range) {
            const parts = range.replace(/bytes=/, '').split('-')
            const start = parseInt(parts[0], 10)
            const end = parts[1] ? parseInt(parts[1], 10) : size - 1
            const chunkSize = end - start + 1

            ctx.status = 206
            ctx.set('Content-Range', `bytes ${start}-${end}/${size}`)
            ctx.set('Accept-Ranges', 'bytes')
            ctx.set('Content-Length', chunkSize)
            ctx.body = createReadStream(resolved, { start, end })
        } else {
            ctx.set('Accept-Ranges', 'bytes')
            ctx.set('Content-Length', size)
            ctx.body = createReadStream(resolved)
        }
    }

    // ========== 配置变化监听 ==========
    function checkConfigChanges() {
        const newLocalPath = api.getConfig('musicFolderLocal') || ''
        if (newLocalPath !== MUSIC_LOCAL_PATH) {
            if (DEBUG) api.log('[Music] Config changed: ' + newLocalPath)
            
            // 路径改变时，清空旧的缓存
            durationCache = {}
            // 删除旧的 duration_cache.json 文件
            try {
                if (existsSync(durationCacheFile)) {
                    unlinkSync(durationCacheFile)
                    if (DEBUG) api.log('[Music] Removed old duration cache file')
                }
            } catch (e) {}
            
            // 清空 playlist
            isScanningComplete = false
            playlist = []
            originalPlaylist = []
            currentIndex = 0
            currentTrack = null
            stopBroadcast()
            
            // 删除旧的 playlist 文件
            try {
                if (existsSync(playlistFile)) {
                    unlinkSync(playlistFile)
                    if (DEBUG) api.log('[Music] Removed old playlist file')
                }
            } catch (e) {}
            
            setTimeout(() => {
                refreshPlaylist()
            }, 1000)
        }
    }

    // ========== Port Check ==========
    function checkPortInUse(port) {
        return new Promise((resolve) => {
            const server = net.createServer()
            server.once('error', (err) => resolve(err.code === 'EADDRINUSE'))
            server.once('listening', () => { server.close(); resolve(false) })
            server.listen(port, '127.0.0.1')
        })
    }

    // ========== Init ==========
    ffmpegPath = findFfmpeg()
    if (ffmpegPath && DEBUG) api.log('[Music] ffmpeg found: ' + ffmpegPath)
    if (!ffmpegPath && DEBUG) api.log('[Music] WARNING: ffmpeg not found! Using default duration (180s).')

    // 加载缓存时已经会验证路径
    await loadDurationCache()

    // 检查 playlist 文件中的路径是否匹配
    let playlistPathMatches = false
    try {
        if (existsSync(playlistFile)) {
            const data = await fs.readFile(playlistFile, 'utf-8')
            const parsed = JSON.parse(data)
            if (parsed.musicLocalPath === MUSIC_LOCAL_PATH) {
                playlistPathMatches = true
            } else if (parsed.musicLocalPath) {
                // 路径不匹配，删除旧文件
                if (DEBUG) api.log('[Music] Playlist path mismatch, deleting old file')
                unlinkSync(playlistFile)
            }
        }
    } catch (e) {}

    // 只有当路径匹配时才尝试加载 playlist
    if (playlistPathMatches) {
        try {
            if (existsSync(playlistFile)) {
                const data = await fs.readFile(playlistFile, 'utf-8')
                const parsed = JSON.parse(data)
                if (parsed.tracks && parsed.tracks.length > 0) {
                    originalPlaylist = parsed.tracks
                    playlist = shuffleArray([...originalPlaylist])
                    currentIndex = parsed.currentIndex || 0
                    if (currentIndex >= playlist.length) currentIndex = 0
                    if (DEBUG) api.log('[Music] Loaded playlist from cache: ' + playlist.length + ' tracks')
                    isScanningComplete = true
                }
            }
        } catch (e) {
            if (DEBUG) api.log('[Music] Failed to load playlist cache: ' + e.message)
        }
    }

    // 如果缓存无效或路径不匹配，重新扫描
    if (!playlistPathMatches || playlist.length === 0) {
        await refreshPlaylist()
    }

    await new Promise(resolve => setTimeout(resolve, 1500))
    isWsPortInUse = await checkPortInUse(WS_PORT)

    if (DEBUG) {
        api.log('[Music] === Configuration ===')
        api.log('[Music] Local Path: ' + (MUSIC_LOCAL_PATH || 'not configured'))
        api.log('[Music] Port: ' + WS_PORT)
        api.log('[Music] Playlist: ' + playlist.length + ' tracks')
        api.log('[Music] Cached durations: ' + Object.keys(durationCache).length)
        api.log('[Music] === Ready ===')
    }

    // 自动播放第一首歌
    if (playlist.length > 0) {
        const firstTrack = playlist[currentIndex >= 0 && currentIndex < playlist.length ? currentIndex : 0]
        if (firstTrack) {
            // 预分析第一首歌
            if (getCachedDuration(firstTrack.name) === null && ffmpegPath) {
                try {
                    await analyzeTrack(firstTrack.name)
                } catch (e) {}
            }
            setTimeout(() => {
                if (currentIndex < 0 || currentIndex >= playlist.length) currentIndex = 0
                const track = playlist[currentIndex]
                if (track) startBroadcast(track)
            }, 500)
        }
    }

    // 定时检查配置变化
    api.setInterval(checkConfigChanges, 10000)

    // 清理断开的客户端
    api.setInterval(() => {
        for (const client of wsClients) {
            if (client.readyState !== 1) wsClients.delete(client)
        }
    }, 30000)

    return {
        async middleware(ctx) {
            const p = ctx.path

            // 音频流 (优先匹配)
            if (p.startsWith('/~/plugins/music-broadcast/audio/')) {
                await handleAudio(ctx)
                return
            }

            // WebSocket
            if (p === '/~/api/music/ws' && ctx.method === 'GET') {
                if (ctx.ws) {
                    handleWebSocket(ctx.ws)
                    return
                }
                ctx.status = 400
                ctx.body = { error: 'WebSocket connection required' }
                return
            }

            // 播放列表
            if (p === '/~/api/music/playlist') {
                await handlePlaylist(ctx)
                return
            }

            // 广播控制
            if (p === '/~/api/music/broadcast' && ctx.method === 'POST') {
                await handleBroadcastControl(ctx)
                return
            }

            // 状态
            if (p === '/~/api/music/status') {
                await handleStatus(ctx)
                return
            }
        },
        unload: function() {
            stopBroadcast()
            stopSQSync()
            if (trackEndTimer) { clearTimeout(trackEndTimer); trackEndTimer = null }
            if (analysisTimer) { clearTimeout(analysisTimer); analysisTimer = null }
            wsClients.clear()
            if (DEBUG) api.log('[Music] Plugin unloaded')
        }
    }
}