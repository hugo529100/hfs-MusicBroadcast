// plugin.js - Music Broadcast System (Local Path Edition)
// reload probe 1
exports.version = 3.3
exports.description = 'Music Broadcast System - Stream music from local folder'
exports.repo = 'hugo529100/hfs-MusicBroadcast'
exports.apiRequired = 8.87
exports.frontend_js = ['main.js']
exports.frontend_css = ['style.css']

exports.changelog = [
    { version: 3.3, message: 'Add a stable display:contents 3D Surround slot immediately right of the exciter slot in the MusicBroadcast panel header. Musicplayer-3DSurround can mount its caller there when the broadcast overlay is active and the VU toolbar temporarily hosts it; the empty slot is invisible while 3D Surround is inactive. No broadcast, DLNA or playback changes.' },
    { version: 3.2, message: 'Add a stable exciter slot in the MusicBroadcast panel header, immediately left of the close button. Musicplayer-Exciter can mount its caller there when the broadcast overlay is active, and the VU-DB-Meter toolbar can temporarily host that same caller. Empty slot uses display:contents and is invisible without the exciter plugin. No broadcast, DLNA or playback changes.' },
    { version: 3.1, message: 'Music Broadcast System local playlist, casting and DLNA integration baseline.' },
]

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
    },
    dlnaEnabled: {
        type: 'boolean',
        defaultValue: true,
        label: 'Enable DLNA Cast Receiver'
    },
    dlnaName: {
        type: 'string',
        defaultValue: 'AudioLab-Borcast',
        label: 'DLNA Device Name',
        helperText: 'Name shown in QQ Music / NetEase / Kugou / DLNA apps. Keep it short and ASCII for best compatibility.'
    },
    dlnaPort: {
        type: 'number',
        defaultValue: 8124,
        label: 'DLNA Control Port',
        helperText: 'HTTP port used for UPnP device description, SOAP control and GENA events.'
    },
    castIdleTimeout: {
        type: 'number',
        defaultValue: 120,
        label: 'Cast Idle Timeout (seconds)',
        helperText: 'How long to wait for the next casted track before resuming the normal playlist. Song switching should not resume the original broadcast.'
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

    const { existsSync, mkdirSync, unlinkSync, readdirSync, statSync, createReadStream, readFileSync, writeFileSync, appendFileSync } = fsSync
    const fs = fsPromises

    const storage = api.storageDir
    const playlistFile = path.join(storage, 'music_playlist.json')
    const durationCacheFile = path.join(storage, 'duration_cache.json')

    try {
        mkdirSync(storage, { recursive: true })
    } catch (e) {}

    // ========== 鑾峰彇閰嶇疆 ==========
    const WS_PORT = api.getConfig('wsPort') || 8123
    const SYNC_DELAY = api.getConfig('syncDelay') || 20
    const DEBUG = api.getConfig('debugMode') === true
    const FFMEG_PATH = api.getConfig('ffmpeg_path') || ''
    const MUSIC_LOCAL_PATH = api.getConfig('musicFolderLocal') || ''
    const DLNA_ENABLED = api.getConfig('dlnaEnabled') !== false
    const DLNA_NAME = (api.getConfig('dlnaName') || 'AudioLab-Borcast').trim() || 'AudioLab-Borcast'
    const DLNA_PORT = parseInt(api.getConfig('dlnaPort'), 10) || 8124
    const CAST_IDLE_TIMEOUT_MS = Math.max(15, parseInt(api.getConfig('castIdleTimeout'), 10) || 120) * 1000

    // 鍐呯疆甯搁噺
    const SYNC_INTERVAL = 100
    const DEFAULT_DURATION = 180
    const ANALYSIS_INTERVAL = 30000

    // DLNA 鎻掓挱
    const CAST_DIR = path.join(storage, 'cast')
    try {
        mkdirSync(CAST_DIR, { recursive: true })
    } catch (e) {}
    const CAST_TRANSCODE_TIMEOUT_MS = 2 * 60 * 60 * 1000
    const CAST_START_BUFFER_BYTES = 32 * 1024
    const CAST_START_BUFFER_TIMEOUT_MS = 15000
    const CAST_QUEUE_MAX = 50
    const CAST_AIRPLAY_QUEUE_MAX = 30
    const CAST_STOP_GRACE_MS = 15000
    const CAST_POST_TRACK_GRACE_MS = 15000
    const CAST_QUEUE_RETENTION_MS = 10 * 60 * 1000
    const CAST_PRESENCE_TIMEOUT_SEC = 180
    const CAST_SUSPEND_TIMEOUT_MS = 30 * 60 * 1000
    const LIVE_CAST_DURATION_SEC = 6 * 60 * 60
    const CAST_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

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
    let switchEpoch = 0
    let isScanningComplete = false
    
    let analysisQueue = []
    let isAnalyzing = false
    let analysisTimer = null

    let sqEnabled = true
    let sqPlaybackStartTime = 0
    let sqTotalDuration = DEFAULT_DURATION
    let sqBroadcastInterval = null
    let sqSyncIntervalMs = 100
    let sqFastUntil = 0

    // ========== DLNA / Cast State ==========
    let isCasting = false
    let castState = null              // 姝ｅ湪鎾斁鐨勬彃鎾?
    let castPreparing = null          // 姝ｅ湪鎺㈡祴/杞夌⒓鐨勬彃鎾?
    let castNext = null               // QPlay SetNextAVTransportURI 闋愮疆鐨勪笅涓€棣?
    let castSaved = null              // 鎻掓挱鍓嶇殑鎾斁娓呭柈鐙€鎱?
    let castResumeTimer = null
    let castStopTimer = null
    let castPresenceTimer = null
    let castPresenceLostTimer = null
    let castPresenceSeen = false
    let castControllerLost = false
    let castEndTimer = null
    let castGeneration = 0
    let castFfmpegProc = null
    let castFiles = new Map()         // id -> 鑷ㄦ檪 mp3 璺緫锛堝惈宸茬祼鏉熶絾鍙兘浠嶅湪涓嬭級鐨勶級
    let castProxies = new Map()       // id -> { url, contentType, createdAt } direct-proxy playback
    let castFileTypes = new Map()     // id -> source MIME for shared audio cache
    let castProxyDownloads = new Map() // id -> { controller, ready } single upstream download
    let castTitleCache = new Map()    // normalized source URI -> { title, artist, duration }
    let castTitleByFile = new Map()   // basename -> { title, artist, duration }
    const CAST_TITLE_CACHE_MAX = 200
    let castSuspended = null          // pause 時保留的插播快照，等控制端 resume
    let castSuspendedTimer = null
    let castQueue = []                // tracks received during this cast session
    let castQueueSeq = 0
    let castQueueClearTimer = null
    let castQueueRevision = 1
    let playlistRevision = 1
    let eventRevision = 0
    let eventBuffer = []
    const EVENT_BUFFER_MAX = 64
    let eventWaiters = new Set()
    let lastDlnaRequest = null
    let castLastError = ''
    let dlnaRuntime = null            // { server, ssdp, renderer, baseUrl }

    // ========== 鏃堕暱缂撳瓨 ==========
    let durationCache = {}

    // ========== 淇敼 loadDurationCache锛屽鍔犺矾寰勯獙璇?==========
    async function loadDurationCache() {
        try {
            if (existsSync(durationCacheFile)) {
                const data = await fs.readFile(durationCacheFile, 'utf-8')
                const parsed = JSON.parse(data)
                
                // 妫€鏌ョ紦瀛樹腑鐨勮矾寰勬槸鍚﹀尮閰?
                if (parsed.musicLocalPath && parsed.musicLocalPath !== MUSIC_LOCAL_PATH) {
                    if (DEBUG) api.log('[Music] Duration cache path mismatch, clearing')
                    durationCache = {}
                    // 鍒犻櫎鏃х紦瀛樻枃浠?
                    try {
                        unlinkSync(durationCacheFile)
                    } catch (e) {}
                    return
                }
                
                durationCache = parsed.cache || parsed  // 鍏煎鏃ф牸寮?
                if (DEBUG) api.log('[Music] Loaded ' + Object.keys(durationCache).length + ' cached durations')
            }
        } catch (e) {
            durationCache = {}
        }
    }

    // ========== 淇敼 saveDurationCache锛屼繚瀛樿矾寰勪俊鎭?==========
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

    // ========== 鏌ユ壘 ffmpeg ==========
    let ffmpegPath = null
    let ffprobePath = null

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

    function findFfprobe() {
        if (ffmpegPath) {
            const sibling = path.join(path.dirname(ffmpegPath), os.platform() === 'win32' ? 'ffprobe.exe' : 'ffprobe')
            if (existsSync(sibling)) return sibling
        }
        try {
            const whichCmd = os.platform() === 'win32' ? 'where' : 'which'
            const result = require('child_process').execSync(whichCmd + ' ffprobe', {
                encoding: 'utf8',
                stdio: ['pipe', 'pipe', 'pipe']
            })
            const foundPath = result.trim().split('\n')[0]
            if (foundPath && existsSync(foundPath)) return foundPath
        } catch (e) {}
        return null
    }

    function execFileAsync(file, args, options) {
        return new Promise((resolve, reject) => {
            execFile(file, args, options || {}, (err, stdout, stderr) => {
                if (err) {
                    err.stdout = stdout
                    err.stderr = stderr
                    reject(err)
                    return
                }
                resolve({ stdout: stdout || '', stderr: stderr || '' })
            })
        })
    }

    // ========== 浣跨敤 ffmpeg 鑾峰彇鏃堕暱 ==========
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

    // ========== 鍒嗘瀽鍗曚釜鏂囦欢 ==========
    async function analyzeTrack(fileName) {
        const cached = getCachedDuration(fileName)
        if (cached !== null) return cached

        if (!ffmpegPath || !MUSIC_LOCAL_PATH) {
            return DEFAULT_DURATION
        }

        // 鐩存帴鍦ㄦ湰鍦拌矾寰勪笅鏌ユ壘鏂囦欢
        let physicalPath = null
        const directPath = path.join(MUSIC_LOCAL_PATH, fileName)
        if (existsSync(directPath)) {
            physicalPath = directPath
        } else {
            // 閫掑綊鎵弿鏌ユ壘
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

    // ========== 鐩存帴鎵弿鏈湴鏂囦欢澶?==========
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

    // ========== 鎵弿闊充箰鏂囦欢 ==========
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

    // ========== 鍚庡彴鍒嗘瀽闃熷垪 ==========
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

    // ========== 淇敼 savePlaylist 鍑芥暟锛屼繚瀛樿矾寰勪俊鎭?==========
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

    // ========== 淇敼 refreshPlaylist 鍑芥暟锛屽鍔犺矾寰勯獙璇?==========
    async function refreshPlaylist() {
        if (DEBUG) api.log('[Music] Refreshing playlist...')

        // 妫€鏌ュ綋鍓嶈矾寰勬槸鍚︿笌缂撳瓨涓殑璺緞鍖归厤
        let cachedPath = null
        try {
            if (existsSync(playlistFile)) {
                const data = await fs.readFile(playlistFile, 'utf-8')
                const parsed = JSON.parse(data)
                cachedPath = parsed.musicLocalPath || null
            }
        } catch (e) {}

        // 濡傛灉璺緞涓嶅尮閰嶏紝娓呯┖缂撳瓨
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
        touchPlaylist()
        
        if (playlist.length > 0 && currentIndex < 0) currentIndex = 0
        if (currentIndex >= playlist.length) currentIndex = 0

        if (isBroadcasting && (!currentTrack || !playlist.find(t => t.name === currentTrack.name))) {
            stopBroadcast()
        }

        await savePlaylist()
        broadcastPlaylistUpdate()

        // 寤虹珛鍒嗘瀽闃熷垪
        analysisQueue = []
        for (const track of playlist) {
            if (getCachedDuration(track.name) === null) {
                analysisQueue.push(track)
            }
        }
        
        if (analysisQueue.length > 0 && ffmpegPath) {
            startAnalysisQueue()
        }

        // 鑷姩鎾斁绗竴棣栨瓕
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
    function startBroadcast(track, startAtSec) {
        const epoch = ++switchEpoch
        if (isBroadcasting) {
            stopBroadcast()
            setTimeout(() => {
                if (epoch !== switchEpoch) return
                doStartBroadcast(track, startAtSec)
            }, 300)
            return
        }
        doStartBroadcast(track, startAtSec)
    }

    function doStartBroadcast(track, startAtSec) {
        if (!track) return
        if (isCasting && !track.cast) {
            castLog('ignore normal broadcast while cast active: ' + track.name)
            return
        }

        const offset = Math.max(0, Number(startAtSec) || 0)
        const playbackBase = Date.now() - offset * 1000
        let duration = track.duration || getCachedDuration(track.name) || DEFAULT_DURATION

        isBroadcasting = true
        isSwitching = false
        currentTrack = track
        broadcastStartTime = playbackBase
        trackStartTime = playbackBase
        sqPlaybackStartTime = playbackBase
        sqTotalDuration = duration

        const idx = playlist.indexOf(track)
        if (idx !== -1) currentIndex = idx

        if (DEBUG) api.log('[Music] Playing: ' + track.name + ' (' + sqTotalDuration + 's)')

        const trackInfo = {
            id: getTrackHash(track),
            name: track.name,
            fileName: track.fileName || track.name,
            url: track.url || getAudioUrl(track.fileName || track.name),
            duration: sqTotalDuration,
            size: track.size || 0,
            cast: !!track.cast,
            live: !!track.live,
            transcoding: !!track.transcoding,
            artist: track.artist || ''
        }

        // 只发 sqInit（不再重复发 broadcastStart），前端统一入口，并按 track.id 去重
        startSQSync(playbackBase)

        if (trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        
        trackEndTimer = setTimeout(() => {
            trackEndTimer = null
            if (isBroadcasting && !isSwitching) {
                if (track.cast || isCasting) {
                    handleCastTrackEnd()
                } else {
                    isSwitching = true
                    playNext()
                }
            }
        }, Math.max(0, sqTotalDuration - offset) * 1000 + 500)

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
                const epoch = ++switchEpoch
                const wasBroadcasting = isBroadcasting
                if (wasBroadcasting) stopBroadcast()
                setTimeout(() => {
                    if (epoch !== switchEpoch) return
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
            const epoch = ++switchEpoch
            isSwitching = true
            stopBroadcast()
            setTimeout(() => {
                if (epoch !== switchEpoch) return
                isSwitching = false
                doStartBroadcast(track)
            }, 300)
        }
    }

    // ========== DLNA Cast / 鎻掓挱 ==========
    function castLog(msg) {
        if (!DEBUG) return
        try {
            appendFileSync(path.join(storage, 'cast-debug.log'), new Date().toISOString() + ' ' + msg + '\n')
        } catch (e) {}
        api.log('[Cast] ' + msg)
    }

    function publishEvent(payload) {
        if (!payload || !payload.type) return
        const event = Object.assign({}, payload, {
            revision: ++eventRevision,
            serverTime: Date.now()
        })
        eventBuffer.push(event)
        if (eventBuffer.length > EVENT_BUFFER_MAX) eventBuffer.shift()
        const waiters = Array.from(eventWaiters)
        eventWaiters.clear()
        for (const waiter of waiters) {
            try { waiter() } catch (e) {}
        }
    }

    function touchCastQueue() {
        castQueueRevision++
    }

    function touchPlaylist() {
        playlistRevision++
    }

    function sendWS(payload) {
        publishEvent(payload)
        const msg = JSON.stringify(payload)
        for (const client of wsClients) {
            if (client.readyState === 1) {
                try { client.send(msg) } catch (e) {}
            }
        }
    }

    function parseClockDuration(raw) {
        if (!raw) return 0
        const s = String(raw).trim()
        if (!s) return 0
        if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s)
        const parts = s.split(':').map(x => parseFloat(x))
        if (parts.some(n => !isFinite(n))) return 0
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
        if (parts.length === 2) return parts[0] * 60 + parts[1]
        return 0
    }

    function getPublicCast() {
        if (castPreparing) {
            return {
                active: false,
                preparing: true,
                title: castPreparing.title || '',
                requestedAt: castPreparing.requestedAt || castRequestedAt || null,
                prepareMs: castPreparing.requestedAt ? Math.max(0, Date.now() - castPreparing.requestedAt) : null,
                source: 'dlna'
            }
        }
        if (!castState) return null
        const duration = castState.duration || 0
        let elapsed
        if (castState.paused) {
            elapsed = castState.pausedAt || 0
        } else {
            elapsed = (Date.now() - castState.startedAt) / 1000
        }
        if (duration > 0) elapsed = Math.min(elapsed, duration)
        return {
            active: !castState.ended,
            id: castState.id,
            title: castState.title,
            artist: castState.artist || '',
            duration: duration,
            actualDuration: castState.actualDuration || 0,
            preview: !!castState.preview,
            startTime: castState.startedAt,
            elapsed: Math.max(0, Math.round(elapsed * 10) / 10),
            requestedAt: castState.requestedAt || null,
            readyAt: castState.startedAt,
            prepareMs: castState.prepareMs != null ? castState.prepareMs : null,
            status: castState.ended ? 'ended' : (castState.paused ? 'paused' : 'playing'),
            live: !!castState.live,
            transcoding: !!castState.transcoding,
            caching: !!castState.caching,
            source: 'dlna'
        }
    }

    async function updateCastActualDuration(id, file) {
        if (!id || !file) return
        try {
            const probe = await probeMedia(file, true)
            const actual = Number(probe.duration) || 0
            if (actual < 1) return
            if (!castState || castState.id !== id || castState.live) return
            castState.actualDuration = actual
            const declared = Number(castState.declaredDuration) || 0
            castState.preview = !!(declared > 0 && actual < declared - 2)
            if (Math.abs(actual - (castState.duration || 0)) > 2) {
                castState.duration = actual
                if (currentTrack && currentTrack.cast) currentTrack.duration = actual
                const qEntry = castQueue.find(function(e) { return e.uri === castState.sourceUri })
                if (qEntry) {
                    qEntry.duration = actual
                    touchCastQueue()
                }
                sqTotalDuration = actual
                if (isBroadcasting && !isSwitching) {
                    const elapsed = Math.max(0, (Date.now() - castState.startedAt) / 1000)
                    const remaining = Math.max(0, actual - elapsed)
                    if (trackEndTimer) {
                        clearTimeout(trackEndTimer)
                        trackEndTimer = null
                    }
                    trackEndTimer = setTimeout(function() {
                        trackEndTimer = null
                        if (isBroadcasting && !isSwitching) handleCastTrackEnd()
                    }, remaining * 1000 + 500)
                }
                castLog('actual duration updated: ' + actual + 's' + (castState.preview ? ' (preview)' : ''))
                broadcastPlaylistUpdate()
            }
        } catch (e) {}
    }

    function cleanupCastFile(id) {
        cancelProxyDownload(id)
        castFileTypes.delete(id)
        const file = castFiles.get(id)
        if (!file) return
        castFiles.delete(id)
        try {
            if (existsSync(file)) unlinkSync(file)
        } catch (e) {
            // Windows 涓婃獢妗堜粛琚畝鍙栨檪鏈冨け鏁楋紝鏅氶粸鍐嶈│涓€娆?
            setTimeout(() => {
                try { if (existsSync(file)) unlinkSync(file) } catch (e2) {}
            }, 60000)
        }
    }

    function cleanupOldCastFiles() {
        try {
            const now = Date.now()
            const keepFiles = new Set()
            if (castState && castState.file) keepFiles.add(path.resolve(castState.file))
            if (castPreparing && castPreparing.file) keepFiles.add(path.resolve(castPreparing.file))
            const survivors = []
            let total = 0
            for (const name of readdirSync(CAST_DIR)) {
                const file = path.join(CAST_DIR, name)
                const resolved = path.resolve(file)
                if (keepFiles.has(resolved)) continue
                try {
                    const st = statSync(file)
                    total += st.size
                    if (now - st.mtimeMs > 2 * 60 * 60 * 1000) {
                        unlinkSync(file)
                        total -= st.size
                    } else {
                        survivors.push({ file: file, size: st.size, mtimeMs: st.mtimeMs })
                    }
                } catch (e) {}
            }
            // 防止大量插播在 2 小時內把磁碟塞滿：超過 1 GB 時從最舊的非當前檔案刪起。
            const MAX_CAST_CACHE_BYTES = 1024 * 1024 * 1024
            if (total > MAX_CAST_CACHE_BYTES) {
                survivors.sort(function(a, b) { return a.mtimeMs - b.mtimeMs })
                let over = total - MAX_CAST_CACHE_BYTES
                for (const item of survivors) {
                    if (over <= 0) break
                    try {
                        unlinkSync(item.file)
                        over -= item.size
                    } catch (e) {}
                }
            }
            const debugLog = path.join(storage, 'cast-debug.log')
            if (existsSync(debugLog) && statSync(debugLog).size > 2 * 1024 * 1024) {
                writeFileSync(debugLog, '')
            }
        } catch (e) {}
    }

    function cancelCastPreparation() {
        if (castFfmpegProc) {
            try { castFfmpegProc.kill() } catch (e) {}
            castFfmpegProc = null
        }
        if (castState && castState.id) cancelProxyDownload(castState.id)
        if (castPreparing) {
            const id = castPreparing.id
            castPreparing = null
            if (id) setTimeout(() => cleanupCastFile(id), 2000)
        }
    }

    async function probeMedia(target, local) {
        if (!ffprobePath) return { duration: 0, hasAudio: true, hasVideo: false }
        const args = ['-v', 'error', '-analyzeduration', '1000000', '-probesize', '500000']
        if (!local) args.push('-user_agent', CAST_UA)
        args.push('-show_entries', 'format=duration', '-show_entries', 'stream=codec_type,codec_name,disposition', '-of', 'json', '-i', target)
        try {
            const { stdout } = await execFileAsync(ffprobePath, args, {
                timeout: 10000,
                windowsHide: true,
                maxBuffer: 2 * 1024 * 1024
            })
            const data = JSON.parse(stdout || '{}')
            const duration = parseFloat(data.format && data.format.duration) || 0
            const streams = Array.isArray(data.streams) ? data.streams : []
            const audioStream = streams.find(s => s.codec_type === 'audio')
            const coverCodecs = ['png', 'mjpeg', 'bmp', 'gif', 'webp']
            const realVideo = streams.some(s => s.codec_type === 'video' &&
                !(s.disposition && s.disposition.attached_pic) &&
                coverCodecs.indexOf(String(s.codec_name || '').toLowerCase()) === -1)
            const result = {
                duration: duration,
                hasAudio: !!audioStream,
                hasVideo: realVideo,
                audioCodec: audioStream ? (audioStream.codec_name || '') : '',
                formatName: (data.format && data.format.format_name) || ''
            }
            castLog('probe ok: duration=' + result.duration + ' audio=' + result.hasAudio + ' video=' + result.hasVideo + ' codec=' + result.audioCodec)
            return result
        } catch (e) {
            castLog('ffprobe failed: ' + (e.message || e))
            return { duration: 0, hasAudio: true, hasVideo: false, audioCodec: '', formatName: '' }
        }
    }

    function castFetchHeaders(uri) {
        const headers = { 'User-Agent': CAST_UA, 'Accept': '*/*', 'Icy-MetaData': '1' }
        try {
            const host = new URL(uri).hostname.toLowerCase()
            if (host.endsWith('qq.com')) {
                headers.Referer = 'https://y.qq.com/'
                headers.Origin = 'https://y.qq.com'
            } else if (host.endsWith('163.com') || host.endsWith('126.net')) {
                headers.Referer = 'https://music.163.com/'
                headers.Origin = 'https://music.163.com'
            } else if (host.endsWith('kugou.com')) {
                headers.Referer = 'https://www.kugou.com/'
                headers.Origin = 'https://www.kugou.com'
            }
        } catch (e) {}
        return headers
    }

    function castRefererHeaders(uri) {
        const headers = castFetchHeaders(uri)
        let out = ''
        if (headers.Referer) out += 'Referer: ' + headers.Referer + '\r\n'
        if (headers.Origin) out += 'Origin: ' + headers.Origin + '\r\n'
        return out
    }

    async function preflightProxy(uri) {
        if (typeof fetch !== 'function') return { ok: false, error: 'fetch unavailable' }
        try {
            const headers = castFetchHeaders(uri)
            headers.Range = 'bytes=0-0'
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 8000)
            const res = await fetch(uri, { method: 'GET', headers: headers, redirect: 'follow', signal: controller.signal })
            clearTimeout(timer)
            const type = res.headers.get('content-type') || ''
            const ok = (res.ok || res.status === 206) && (!type || /audio|octet-stream/i.test(type))
            try { await res.body?.cancel() } catch (e) {}
            return { ok: ok, status: res.status, contentType: type }
        } catch (e) {
            return { ok: false, error: e && e.message ? e.message : String(e) }
        }
    }

    function looksLikeMp3(uri) {
        try {
            return /\.mp3(\?|$)/i.test(new URL(uri).pathname)
        } catch (e) {
            return /\.mp3(\?|$)/i.test(String(uri))
        }
    }

    function castUriKey(uri) {
        try {
            const u = new URL(String(uri))
            return u.origin + u.pathname
        } catch (e) {
            return String(uri || '').split('?')[0]
        }
    }

    function castFileKey(uri) {
        try {
            return decodeURIComponent(new URL(String(uri)).pathname.split('/').pop() || '').toLowerCase()
        } catch (e) {
            return String(uri || '').split('?')[0].split('/').pop().toLowerCase()
        }
    }

    function rememberCastMeta(uri, metadata) {
        if (!uri || !metadata || !metadata.title) return
        const key = castUriKey(uri)
        const value = {
            title: String(metadata.title),
            artist: metadata.artist ? String(metadata.artist) : '',
            duration: parseClockDuration(metadata.duration) || 0
        }
        castTitleCache.set(key, value)
        const fileKey = castFileKey(uri)
        if (fileKey) castTitleByFile.set(fileKey, value)
        if (castTitleCache.size > CAST_TITLE_CACHE_MAX) {
            const first = castTitleCache.keys().next().value
            if (first) castTitleCache.delete(first)
        }
        if (castTitleByFile.size > CAST_TITLE_CACHE_MAX) {
            const firstFile = castTitleByFile.keys().next().value
            if (firstFile) castTitleByFile.delete(firstFile)
        }
    }

    function getCastMeta(uri) {
        const key = castUriKey(uri)
        const exact = castTitleCache.get(key)
        if (exact) return exact
        const fileKey = castFileKey(uri)
        return fileKey ? (castTitleByFile.get(fileKey) || null) : null
    }

    function castQueueTitle(uri, metadata) {
        if (metadata && metadata.title) return String(metadata.title)
        const remembered = getCastMeta(uri)
        if (remembered && remembered.title) return remembered.title
        try {
            return decodeURIComponent((uri.split('?')[0].split('/').pop() || 'DLNA Cast')).slice(0, 120) || 'DLNA Cast'
        } catch (e) {
            return 'DLNA Cast'
        }
    }

    function castQueueEntry(uri, metadata, status) {
        rememberCastMeta(uri, metadata)
        const remembered = getCastMeta(uri)
        const title = castQueueTitle(uri, metadata)
        const artist = (metadata && metadata.artist) ? String(metadata.artist) : ((remembered && remembered.artist) || '')
        const duration = (metadata ? parseClockDuration(metadata.duration) : 0) || ((remembered && remembered.duration) || 0)
        let entry = castQueue.find(e => e.uri === uri) ||
            castQueue.find(e => e.title === title && e.artist === artist && duration > 0 && Math.abs(e.duration - duration) < 1)
        if (!entry) {
            entry = {
                key: 'cast-' + (++castQueueSeq),
                title: title,
                artist: artist,
                duration: duration,
                uri: uri,
                status: status || 'queued',
                addedAt: Date.now()
            }
            castQueue.push(entry)
            if (castQueue.length > CAST_QUEUE_MAX) castQueue.splice(0, castQueue.length - CAST_QUEUE_MAX)
        } else {
            entry.title = title
            entry.artist = artist
            if (duration > 0) entry.duration = duration
            entry.uri = uri
            if (status) entry.status = status
        }
        touchCastQueue()
        return entry
    }

    function markCastQueuePlaying(uri, info) {
        for (const entry of castQueue) {
            if (entry.status === 'playing' || entry.status === 'next') entry.status = 'played'
        }
        const entry = castQueueEntry(uri, info ? { title: info.title, artist: info.artist, duration: info.duration } : null, 'playing')
        entry.status = 'playing'
        touchCastQueue()
        return entry
    }

    function markCastQueueNext(uri, metadata) {
        for (const entry of castQueue) {
            if (entry.status === 'next') entry.status = 'queued'
        }
        const entry = castQueueEntry(uri, metadata, 'next')
        entry.status = 'next'
        touchCastQueue()
        return entry
    }

    function markCastQueueFailed(uri) {
        const entry = castQueue.find(e => e.uri === uri)
        if (entry) entry.status = 'failed'
        touchCastQueue()
    }

    function markCastQueuePlayed(uri) {
        let entry = null
        for (let i = castQueue.length - 1; i >= 0; i--) {
            const e = castQueue[i]
            if (e.status === 'playing' && (e.uri === uri || e.airplay)) {
                entry = e
                break
            }
        }
        if (!entry) entry = castQueue.find(e => e.uri === uri)
        if (entry) {
            entry.status = 'played'
            if (entry.airplay && entry.addedAt) {
                entry.duration = Math.max(1, Math.round((Date.now() - entry.addedAt) / 1000))
            }
        }
        touchCastQueue()
    }

    function transcodeCast(uri, outFile, gen, onReady, onDone) {
        if (!ffmpegPath) {
            const err = new Error('ffmpeg not found')
            try { onDone && onDone(err, 'ffmpeg not found') } catch (e) {}
            try { onReady && onReady(err) } catch (e) {}
            return null
        }
        const args = [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-user_agent', CAST_UA
        ]
        const extraHeaders = castRefererHeaders(uri)
        if (extraHeaders) args.push('-headers', extraHeaders)
        args.push(
            '-i', uri,
            '-vn', '-acodec', 'libmp3lame', '-b:a', '320k',
            '-flush_packets', '1',
            '-f', 'mp3', outFile
        )
        let ready = false
        let pollTimer = null
        const finishReady = function(err) {
            if (ready) return
            ready = true
            if (pollTimer) {
                clearInterval(pollTimer)
                pollTimer = null
            }
            try { onReady && onReady(err || null) } catch (e) {}
        }
        const child = execFile(ffmpegPath, args, {
            timeout: CAST_TRANSCODE_TIMEOUT_MS,
            windowsHide: true,
            maxBuffer: 20 * 1024 * 1024
        }, (err, stdout, stderr) => {
            if (castFfmpegProc === child) castFfmpegProc = null
            if (pollTimer) {
                clearInterval(pollTimer)
                pollTimer = null
            }
            if (gen !== castGeneration) {
                const cancelled = new Error('cancelled')
                if (!ready) finishReady(cancelled)
                return
            }
            const detail = err ? String(stderr || err.message || '').trim().slice(-400) : ''
            if (err) castLog('ffmpeg failed: ' + detail)
            else castLog('ffmpeg done: ' + outFile)
            if (!ready) finishReady(err ? new Error(detail || 'ffmpeg failed') : null)
            try { onDone && onDone(err ? new Error(detail || 'ffmpeg failed') : null, detail) } catch (e) {}
        })
        castLog('ffmpeg start: ' + uri.slice(0, 100))
        castFfmpegProc = child
        // 不等整首下載完：檔案一有足夠的前導音頻就讓控制端/播放端先發聲。
        pollTimer = setInterval(function() {
            if (ready) return
            try {
                if (fsSync.existsSync(outFile) && statSync(outFile).size >= CAST_START_BUFFER_BYTES) {
                    finishReady(null)
                }
            } catch (e) {}
        }, 100)
        return child
    }

    function isDirectAudio(uri, probe, contentType) {
        const codec = String((probe && probe.audioCodec) || '').toLowerCase()
        if (['mp3', 'aac', 'flac', 'vorbis', 'opus', 'pcm_s16le', 'pcm_s24le', 'alac'].includes(codec)) return true
        const mime = String(contentType || '').toLowerCase()
        if (/^audio\//.test(mime) || mime === 'application/ogg') return true
        try {
            const ext = path.extname(new URL(uri).pathname).toLowerCase()
            return ['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.opus', '.oga'].includes(ext)
        } catch (e) {
            return /\.(mp3|m4a|aac|flac|wav|ogg|opus|oga)(\?|$)/i.test(String(uri))
        }
    }

    function cancelProxyDownload(id) {
        const dl = castProxyDownloads.get(id)
        if (!dl) return
        try { dl.controller.abort() } catch (e) {}
        castProxyDownloads.delete(id)
    }

    function parseIcyStreamTitle(text) {
        const match = /StreamTitle\s*=\s*'((?:\\.|[^'])*)'/i.exec(String(text || ''))
        if (!match) return null
        return match[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\').trim()
    }

    function applyIcyMetadata(id, text) {
        const value = parseIcyStreamTitle(text)
        if (!value || !castState || castState.id !== id) return
        let title = value
        let artist = ''
        const sep = value.indexOf(' - ')
        if (sep > 0) {
            artist = value.slice(0, sep).trim()
            title = value.slice(sep + 3).trim()
        }
        if (!title || title === castState.title) return
        castState.title = title
        castState.artist = artist
        castState.airplay = true
        if (currentTrack && currentTrack.cast) {
            currentTrack.name = title
            currentTrack.artist = artist
        }

        // AirPlay/ICY 是連續 stream，但每個 StreamTitle 都是一首新歌：
        // 保留成可滾動的歷史，而不是把同一個 queue entry 一直改名。
        const now = Date.now()
        let current = null
        for (let i = castQueue.length - 1; i >= 0; i--) {
            if (castQueue[i].status === 'playing') {
                current = castQueue[i]
                break
            }
        }
        if (current && !current.airplay) {
            // AirConnect 一開始的 "Streaming from AirConnect" 佔位項目，
            // 第一個 metadata 到來時直接變成第一首歌。
            current.title = title
            current.artist = artist
            current.airplay = true
            current.addedAt = now
            current.duration = 0
            current.status = 'playing'
        } else {
            if (current && current.airplay) {
                current.status = 'played'
                current.duration = Math.max(1, Math.round((now - (current.addedAt || now)) / 1000))
            }
            castQueue.push({
                key: 'cast-' + now + '-' + castQueue.length,
                uri: castState.sourceUri + '#icy-' + now,
                title: title,
                artist: artist,
                duration: 0,
                status: 'playing',
                airplay: true,
                addedAt: now
            })
        }
        while (castQueue.filter(function(e) { return e.airplay }).length > CAST_AIRPLAY_QUEUE_MAX) {
            const oldIndex = castQueue.findIndex(function(e) { return e.airplay && e.status !== 'playing' })
            if (oldIndex < 0) break
            castQueue.splice(oldIndex, 1)
        }
        if (castQueue.length > CAST_QUEUE_MAX) {
            castQueue.splice(0, castQueue.length - CAST_QUEUE_MAX)
        }
        touchCastQueue()
        castLog('ICY metadata: ' + (artist ? artist + ' - ' : '') + title)
        broadcastPlaylistUpdate()
    }

    function createIcyParser(metaint) {
        const interval = Math.max(0, parseInt(metaint, 10) || 0)
        if (!interval) {
            return {
                enabled: false,
                push: function(chunk) { return { audio: [chunk], metadata: [] } }
            }
        }
        let stage = 'audio'
        let audioLeft = interval
        let metaLeft = 0
        let metaChunks = []
        return {
            enabled: true,
            push: function(chunk) {
                const audio = []
                const metadata = []
                let pos = 0
                while (pos < chunk.length) {
                    if (stage === 'audio') {
                        const take = Math.min(audioLeft, chunk.length - pos)
                        if (take > 0) {
                            audio.push(chunk.subarray(pos, pos + take))
                            pos += take
                            audioLeft -= take
                        }
                        if (audioLeft === 0) stage = 'length'
                    } else if (stage === 'length') {
                        const lengthByte = chunk[pos++]
                        metaLeft = lengthByte * 16
                        if (metaLeft > 0) {
                            metaChunks = []
                            stage = 'metadata'
                        } else {
                            audioLeft = interval
                            stage = 'audio'
                        }
                    } else {
                        const take = Math.min(metaLeft, chunk.length - pos)
                        if (take > 0) {
                            metaChunks.push(Buffer.from(chunk.subarray(pos, pos + take)))
                            pos += take
                            metaLeft -= take
                        }
                        if (metaLeft === 0) {
                            const text = Buffer.concat(metaChunks).toString('utf8').replace(/\0+$/g, '')
                            if (text.trim()) metadata.push(text)
                            audioLeft = interval
                            stage = 'audio'
                        }
                    }
                }
                return { audio: audio, metadata: metadata }
            }
        }
    }

    // Single upstream fetch shared by every page. The file grows while the source
    // downloads; /cast/<id>.mp3 follows it with a growing read stream. This keeps
    // original audio quality (no 128k transcode) and avoids N pages opening N
    // upstream CDN connections.
    function startSharedProxyCast(uri, id, file, gen, contentTypeHint, onReady, onDone) {
        const controller = new AbortController()
        let ready = false
        let finished = false
        let fh = null
        const dl = { controller: controller, ready: false }
        castProxyDownloads.set(id, dl)
        castFiles.set(id, file)
        castFileTypes.set(id, contentTypeHint || 'audio/mpeg')
        const finishReady = function(err) {
            if (ready) return
            ready = true
            dl.ready = true
            try { onReady && onReady(err || null) } catch (e) {}
        }
        const finishDone = function(err) {
            if (finished) return
            finished = true
            try { onDone && onDone(err || null) } catch (e) {}
        }
        ;(async function() {
            let headerTimer = setTimeout(function() { try { controller.abort() } catch (e) {} }, 15000)
            try {
                const res = await fetch(uri, {
                    method: 'GET',
                    headers: castFetchHeaders(uri),
                    redirect: 'follow',
                    signal: controller.signal
                })
                clearTimeout(headerTimer)
                if (!res.ok && res.status !== 206) throw new Error('source HTTP ' + res.status)
                const type = res.headers.get('content-type') || ''
                if (/^audio\//i.test(type) || type === 'application/ogg') {
                    castFileTypes.set(id, type)
                }
                if (!res.body) throw new Error('source has no body')
                fh = await fsPromises.open(file, 'w')
                const reader = res.body.getReader()
                const icyParser = createIcyParser(res.headers.get('icy-metaint'))
                let total = 0
                while (true) {
                    const chunk = await reader.read()
                    if (chunk.done) break
                    if (!chunk.value || !chunk.value.length) continue
                    const parsed = icyParser.push(chunk.value)
                    for (const audioChunk of parsed.audio) {
                        if (!audioChunk.length) continue
                        await fh.write(audioChunk)
                        total += audioChunk.length
                    }
                    for (const metadata of parsed.metadata) {
                        applyIcyMetadata(id, metadata)
                    }
                    if (!ready && total >= CAST_START_BUFFER_BYTES) finishReady(null)
                }
                await fh.close()
                fh = null
                castProxyDownloads.delete(id)
                if (!ready) finishReady(null)
                castLog('shared cache complete: ' + id + ' bytes=' + total)
                finishDone(null)
            } catch (e) {
                clearTimeout(headerTimer)
                if (fh) {
                    try { await fh.close() } catch (e2) {}
                    fh = null
                }
                castProxyDownloads.delete(id)
                const cancelled = gen !== castGeneration || (e && e.name === 'AbortError')
                const err = cancelled ? new Error('cancelled') : new Error(e && e.message ? e.message : String(e))
                if (!ready) finishReady(err)
                castLog('shared cache failed: ' + err.message)
                finishDone(err)
            }
        })()
        return controller
    }

    async function prepareSharedProxyCast(opts) {
        const id = opts.id
        const uri = opts.uri
        const gen = opts.gen
        const requestedAt = opts.requestedAt || Date.now()
        const file = path.join(CAST_DIR, id + '.mp3')
        castFiles.set(id, file)
        castPreparing.file = file
        let failed = null
        let readyTimer = null
        const ready = new Promise(function(resolve, reject) {
            readyTimer = setTimeout(function() {
                readyTimer = null
                cancelProxyDownload(id)
                reject(new Error('timeout waiting for first audio bytes'))
            }, CAST_START_BUFFER_TIMEOUT_MS)
            startSharedProxyCast(uri, id, file, gen, opts.contentType || 'audio/mpeg', function(err) {
                if (readyTimer) {
                    clearTimeout(readyTimer)
                    readyTimer = null
                }
                if (err) reject(err)
                else resolve()
            }, function(err) {
                if (gen !== castGeneration) return
                if (err) {
                    failed = err.message || String(err)
                    castLastError = failed
                    if (castState && castState.id === id) {
                        castState.caching = false
                        castLog('shared cache failed after start: ' + failed)
                        finishCast('cache-failed', 0)
                    }
                } else if (castState && castState.id === id) {
                    castState.caching = false
                    castLog('shared cache complete: ' + id)
                    setTimeout(function() { updateCastActualDuration(id, file) }, 300)
                }
            })
        })
        try {
            await ready
        } finally {
            if (readyTimer) {
                clearTimeout(readyTimer)
                readyTimer = null
            }
        }
        if (gen !== castGeneration) return false
        if (failed) throw new Error(failed)
        beginCastPlayback({
            id: id,
            uri: uri,
            title: opts.title,
            artist: opts.artist,
            duration: opts.duration,
            declaredDuration: opts.declaredDuration || 0,
            file: file,
            caching: true,
            live: !!opts.live,
            contentType: opts.contentType || 'audio/mpeg',
            requestedAt: opts.requestedAt || requestedAt,
            startAtSec: opts.startAtSec || 0,
            gen: gen
        })
        setTimeout(function() {
            if (castState && castState.id === id && !castState.caching) updateCastActualDuration(id, file)
        }, 500)
        return true
    }

    async function startCast(uri, metadata, startAtSec) {
        if (!uri || !/^https?:\/\//i.test(uri)) {
            castLog('unsupported cast URI: ' + String(uri).slice(0, 80))
            if (!isCasting && dlnaRuntime && dlnaRuntime.renderer) {
                try { dlnaRuntime.renderer.reflectTransportState('STOPPED') } catch (e) {}
            }
            return
        }

        const gen = ++castGeneration
        castLastError = ''
        cancelCastPreparation()
        if (castSuspended) cleanupSuspendedCast()
        if (castResumeTimer) {
            clearTimeout(castResumeTimer)
            castResumeTimer = null
        }
        clearCastStopGrace()
        castPresenceSeen = false
        rememberCastMeta(uri, metadata)
        let rememberedMeta = getCastMeta(uri)
        if (!rememberedMeta) {
            const queued = castQueue.find(function(e) { return e.uri === uri })
            if (queued) rememberedMeta = { title: queued.title, artist: queued.artist, duration: queued.duration }
        }
        if (!rememberedMeta && castState && castState.sourceUri === uri) {
            rememberedMeta = { title: castState.title, artist: castState.artist, duration: castState.duration }
        }
        if (!rememberedMeta) {
            const castPath = /\/cast\/([a-f0-9]{16})\.mp3/i.exec(String(uri).split('?')[0])
            if (castPath && castState && castState.id === castPath[1]) {
                rememberedMeta = { title: castState.title, artist: castState.artist, duration: castState.duration }
            }
        }
        const title = (metadata && metadata.title ? String(metadata.title) : '') ||
            (rememberedMeta && rememberedMeta.title) ||
            decodeURIComponent((uri.split('?')[0].split('/').pop() || 'DLNA Cast')).slice(0, 120) ||
            'DLNA Cast'
        const artist = (metadata && metadata.artist ? String(metadata.artist) : '') ||
            ((rememberedMeta && rememberedMeta.artist) || '')
        const metaDuration = parseClockDuration(metadata && metadata.duration) || ((rememberedMeta && rememberedMeta.duration) || 0)
        const requestedAt = castRequestedAt || Date.now()
        const id = crypto.randomBytes(8).toString('hex')
        castPreparing = { gen, id, uri, title, artist, file: null, startAtSec: startAtSec || 0, requestedAt: requestedAt }
        castLog('receiving: ' + title + ' <- ' + uri.slice(0, 100))

        // 快速路径：看起来就是 MP3 的，先 preflight；成功就立刻 beginCastPlayback(proxy)，
        // probeMedia 在后台补 duration，不阻塞前端开始播放。
        const fastMp3 = looksLikeMp3(uri) && !startAtSec
        if (fastMp3) {
            const pre = await preflightProxy(uri)
            if (gen !== castGeneration) return
            if (pre.ok) {
                try {
                    await prepareSharedProxyCast({
                        id: id,
                        uri: uri,
                        title: title,
                        artist: artist,
                        duration: metaDuration || DEFAULT_DURATION,
                        declaredDuration: metaDuration,
                        contentType: pre.contentType || 'audio/mpeg',
                        requestedAt: requestedAt,
                        startAtSec: startAtSec,
                        gen: gen
                    })
                } catch (e) {
                    if (gen !== castGeneration) return
                    castLastError = e && e.message ? e.message : String(e)
                    castLog('fast audio cache failed: ' + castLastError)
                    markCastQueueFailed(uri)
                    castPreparing = null
                    setTimeout(() => cleanupCastFile(id), 2000)
                    broadcastPlaylistUpdate()
                    return
                }
                probeMedia(uri, false).then(probe => {
                    if (gen !== castGeneration) return
                    if (!castState || castState.id !== id) return
                    const d = probe.duration || metaDuration || 0
                    if (d >= 1 && Math.abs(d - castState.duration) > 1) {
                        castState.duration = d
                        sqTotalDuration = d
                        // 只修正伺服器端定時，不發全量 playlistUpdate
                        if (isBroadcasting && currentTrack && currentTrack.cast && trackEndTimer) {
                            clearTimeout(trackEndTimer)
                            trackEndTimer = null
                            const elapsed = (Date.now() - trackStartTime) / 1000
                            const remaining = Math.max(0, d - elapsed)
                            trackEndTimer = setTimeout(() => {
                                trackEndTimer = null
                                if (isBroadcasting && !isSwitching) handleCastTrackEnd()
                            }, remaining * 1000 + 500)
                        }
                    }
                }).catch(() => {})
                return
            }
            castLog('fast mp3 preflight failed, fallback: ' + (pre.status || pre.error || ''))
        }

        try {
            // probe 与 preflight 并行，省一次 RTT
            const [probe, pre] = await Promise.all([
                probeMedia(uri, false),
                preflightProxy(uri)
            ])
            if (gen !== castGeneration) return
            if (probe.hasAudio === false) throw new Error('no audio stream')

            let duration = probe.duration || metaDuration || 0

            // 無固定長度（AirPlay / AirConnect 的 live audio stream）：
            // 單一 upstream 共享快取成長檔，所有頁面讀同一個檔案。
            if (!probe.hasVideo && duration < 1) {
                if (pre.ok) {
                    await prepareSharedProxyCast({
                        id: id,
                        uri: uri,
                        title: title,
                        artist: artist,
                        duration: LIVE_CAST_DURATION_SEC,
                        declaredDuration: 0,
                        live: true,
                        contentType: pre.contentType || 'audio/mpeg',
                        requestedAt: requestedAt,
                        startAtSec: startAtSec,
                        gen: gen
                    })
                    return
                }
                throw new Error('live stream preflight failed: ' + (pre.status || pre.error || ''))
            }

            // 瀏覽器可播的音頻格式：直接共享快取原始位元流，不轉 128k。
            // 視頻容器一律走 ffmpeg 抽音軌，不直接快取 video/mp4。
            if (!probe.hasVideo && isDirectAudio(uri, probe, pre.contentType) && duration >= 1) {
                if (pre.ok) {
                    await prepareSharedProxyCast({
                        id: id,
                        uri: uri,
                        title: title,
                        artist: artist,
                        duration: duration,
                        declaredDuration: metaDuration,
                        contentType: pre.contentType || 'audio/mpeg',
                        requestedAt: requestedAt,
                        startAtSec: startAtSec,
                        gen: gen
                    })
                    return
                }
                castLog('audio preflight failed, fallback to transcode: ' + (pre.status || pre.error || ''))
            }

            const file = path.join(CAST_DIR, id + '.mp3')
            castFiles.set(id, file)
            castPreparing.file = file
            let transcodeCompleted = false
            let transcodeFailed = null
            let readyTimer = null
            const ready = new Promise(function(resolve, reject) {
                readyTimer = setTimeout(function() {
                    readyTimer = null
                    reject(new Error('timeout waiting for first audio fragment'))
                }, CAST_START_BUFFER_TIMEOUT_MS)
                transcodeCast(uri, file, gen, function(err) {
                    if (readyTimer) {
                        clearTimeout(readyTimer)
                        readyTimer = null
                    }
                    if (err) reject(err)
                    else resolve()
                }, function(err, detail) {
                    if (gen !== castGeneration) return
                    if (err) {
                        castLastError = detail || String(err.message || err)
                        transcodeFailed = castLastError
                        if (castState && castState.id === id) {
                            castState.transcoding = false
                            castLog('transcode failed after start: ' + castLastError)
                            finishCast('transcode-failed', 0)
                        }
                    } else {
                        transcodeCompleted = true
                        if (castState && castState.id === id) castState.transcoding = false
                        castLog('transcode complete: ' + file)
                        setTimeout(function() { updateCastActualDuration(id, file) }, 300)
                    }
                })
            })
            try {
                await ready
            } finally {
                if (readyTimer) {
                    clearTimeout(readyTimer)
                    readyTimer = null
                }
            }
            if (gen !== castGeneration) return
            if (transcodeFailed) throw new Error(transcodeFailed)

            if (!duration || duration < 1) {
                const localProbe = await probeMedia(file, true)
                if (gen !== castGeneration) return
                duration = localProbe.duration || 0
            }
            if (!duration || duration < 1) duration = metaDuration
            if (!duration || duration < 1) throw new Error('cannot determine duration (live streams are not supported yet)')

            beginCastPlayback({
                id: id,
                uri: uri,
                title: title,
                artist: artist,
                duration: duration,
                declaredDuration: metaDuration,
                file: file,
                transcoding: !transcodeCompleted,
                requestedAt: requestedAt,
                startAtSec: startAtSec,
                gen: gen
            })
            setTimeout(function() {
                if (castState && castState.id === id && !castState.transcoding) updateCastActualDuration(id, file)
            }, 500)
        } catch (e) {
            if (gen !== castGeneration) return
            if (castFfmpegProc) {
                try { castFfmpegProc.kill() } catch (e2) {}
                castFfmpegProc = null
            }
            castLastError = (e && e.message ? e.message : String(e))
            castLog('cast failed: ' + castLastError)
            markCastQueueFailed(uri)
            castPreparing = null
            setTimeout(() => cleanupCastFile(id), 2000)
            if (!isCasting && dlnaRuntime && dlnaRuntime.renderer) {
                try { dlnaRuntime.renderer.reflectTransportState('STOPPED') } catch (e2) {}
            }
            if (isCasting && castState && castState.ended) scheduleCastIdleTimeout()
            broadcastPlaylistUpdate()
        }
    }

    function beginCastPlayback(info) {
        const castStartAtSec = Math.max(0, Number(info.startAtSec) || 0)
        clearCastQueueRetention()
        castControllerLost = false
        if (!castSaved) {
            const savedDuration = currentTrack ?
                (currentTrack.duration || getCachedDuration(currentTrack.name) || DEFAULT_DURATION) : DEFAULT_DURATION
            let savedPosition = 0
            if (isBroadcasting && trackStartTime) {
                savedPosition = Math.max(0, (Date.now() - trackStartTime) / 1000)
                if (savedDuration > 0) savedPosition = savedPosition % savedDuration
            }
            castSaved = {
                index: currentIndex,
                track: currentTrack,
                wasBroadcasting: isBroadcasting,
                position: savedPosition,
                savedAt: Date.now()
            }
        }
        if (castState && castState.id) {
            const oldId = castState.id
            const oldProxy = !!castState.proxy
            setTimeout(() => {
                if (oldProxy) castProxies.delete(oldId)
                else cleanupCastFile(oldId)
            }, 60000)
        }
        if (castState) {
            castPresenceSeen = !!(dlnaRuntime && dlnaRuntime.renderer && dlnaRuntime.renderer.subscriptions &&
                dlnaRuntime.renderer.subscriptions.size > 0)
        }
        castPreparing = null
        castPending = null
        if (castResumeTimer) {
            clearTimeout(castResumeTimer)
            castResumeTimer = null
        }
        clearCastStopGrace()
        castPresenceSeen = !!(dlnaRuntime && dlnaRuntime.renderer && dlnaRuntime.renderer.subscriptions &&
            dlnaRuntime.renderer.subscriptions.size > 0)
        if (info.proxy) {
            castProxies.set(info.id, {
                url: info.uri,
                contentType: info.contentType || 'audio/mpeg',
                live: !!info.live,
                createdAt: Date.now()
            })
        }
        castState = {
            id: info.id,
            sourceUri: info.uri,
            title: info.title,
            artist: info.artist,
            duration: info.duration,
            declaredDuration: info.declaredDuration || 0,
            actualDuration: 0,
            preview: false,
            startedAt: Date.now() - castStartAtSec * 1000,
            requestedAt: info.requestedAt || Date.now(),
            prepareMs: Math.max(0, Date.now() - (info.requestedAt || Date.now())),
            file: info.proxy ? null : info.file,
            proxy: !!info.proxy,
            live: !!info.live,
            transcoding: !!info.transcoding,
            caching: !!info.caching,
            contentType: info.contentType || 'audio/mpeg',
            gen: info.gen,
            ended: false,
            paused: false,
            pausedAt: 0
        }
        isCasting = true
        isSwitching = false
        switchEpoch++
        currentIndex = -1
        markCastQueuePlaying(info.uri, info)

        const track = {
            name: info.title,
            fileName: '__cast__',
            url: '/~/plugins/music-broadcast/cast/' + info.id + '.mp3',
            duration: info.duration,
            cast: true,
            live: !!info.live,
            transcoding: !!info.transcoding,
            artist: info.artist,
            size: 0,
            mtime: null
        }
        doStartBroadcast(track, castStartAtSec)
        if (info.live && trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        if (dlnaRuntime && dlnaRuntime.renderer) {
            try { dlnaRuntime.renderer.reflectTransportState('PLAYING') } catch (e) {}
        }
        broadcastPlaylistUpdate()
        castLog('cast started: ' + info.title + ' (' + info.duration + 's, ' + (info.live ? 'live proxy' : (info.proxy ? 'direct proxy' : 'transcoded')) + ')')
    }

    function scheduleCastIdleTimeout(timeoutMs) {
        clearCastStopGrace()
        if (castResumeTimer) clearTimeout(castResumeTimer)
        castResumeTimer = setTimeout(() => {
            castResumeTimer = null
            if (isCasting && castState && castState.ended) {
                castLog('cast idle timeout, resuming playlist')
                finishCast('idle-timeout', 0)
            }
        }, timeoutMs || CAST_IDLE_TIMEOUT_MS)
    }

    function clearCastStopGrace() {
        if (castStopTimer) {
            clearTimeout(castStopTimer)
            castStopTimer = null
        }
    }

    function scheduleCastStopGrace() {
        clearCastStopGrace()
        castStopTimer = setTimeout(() => {
            castStopTimer = null
            if (isCasting && castState && castState.ended) {
                castLog('controller Stop grace expired, resuming playlist')
                finishCast('controller-stop', 0)
            }
        }, CAST_STOP_GRACE_MS)
    }

    function clearCastQueueRetention() {
        if (castQueueClearTimer) {
            clearTimeout(castQueueClearTimer)
            castQueueClearTimer = null
        }
    }

    function scheduleCastQueueRetention() {
        clearCastQueueRetention()
        castQueueClearTimer = setTimeout(function() {
            castQueueClearTimer = null
            if (isCasting) return
            castQueue = []
            touchCastQueue()
            broadcastPlaylistUpdate()
            castLog('cast queue history expired')
        }, CAST_QUEUE_RETENTION_MS)
    }

    function checkCastPresence() {
        if (!isCasting || !castState) return
        const subs = dlnaRuntime && dlnaRuntime.renderer && dlnaRuntime.renderer.subscriptions
        if (!subs) return
        if (subs.size > 0) {
            castPresenceSeen = true
            castControllerLost = false
            if (castPresenceLostTimer) {
                clearTimeout(castPresenceLostTimer)
                castPresenceLostTimer = null
            }
            return
        }
        if (!castPresenceSeen) return
        if (castPresenceLostTimer) return
        castPresenceLostTimer = setTimeout(() => {
            castPresenceLostTimer = null
            if (!isCasting || !castState) return
            const current = dlnaRuntime && dlnaRuntime.renderer && dlnaRuntime.renderer.subscriptions
            if (current && current.size > 0) {
                castPresenceSeen = true
                castControllerLost = false
                return
            }
            castControllerLost = true
            // 手機 App 關閉時，不要立刻切回原歌單；讓目前這首插播自然播完。
            // 已經播完／暫停／live stream 才直接恢復。
            if (castState.ended || castState.paused || castState.live) {
                castLog('controller GENA gone; resuming playlist')
                finishCast('controller-disconnected', 0)
                return
            }
            castLog('controller GENA gone; finish current cast then resume')
            broadcastPlaylistUpdate()
        }, 15000)
    }

    function handleCastTrackEnd() {
        if (!isCasting || !castState || castState.ended) return
        castState.ended = true
        castState.endedAt = Date.now()
        if (trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        if (dlnaRuntime && dlnaRuntime.renderer) {
            try { dlnaRuntime.renderer.reflectTransportState('STOPPED') } catch (e) {}
        }
        sendWS({ type: 'castEnded', title: castState.title, timestamp: Date.now() })
        markCastQueuePlayed(castState.sourceUri)
        castLog('cast track ended: ' + castState.title)
        broadcastPlaylistUpdate()
        clearCastStopGrace()

        if (castControllerLost) {
            castLog('cast ended after controller gone; resuming playlist')
            finishCast('controller-disconnected', 0)
            return
        }
        if (castNext) {
            maybeStartNextCast()
            return
        }
        // 不立即恢復原歌單：切換歌曲的空檔要繼續保持 BROADCAST，
        // 但沒有下一首時只等 15 秒，避免 App 關閉後一直停在停止狀態。
        scheduleCastIdleTimeout(CAST_POST_TRACK_GRACE_MS)
    }

    function maybeStartNextCast() {
        const next = castNext
        castNext = null
        if (!next) return false
        castLog('starting preset next cast: ' + next.uri.slice(0, 80))
        setTimeout(() => { startCast(next.uri, next.meta, 0) }, 150)
        return true
    }

    function finishCast(reason, delay) {
        const hadCast = !!castState
        cleanupSuspendedCast()
        isCasting = false
        castPresenceSeen = false
        castControllerLost = false
        if (castResumeTimer) {
            clearTimeout(castResumeTimer)
            castResumeTimer = null
        }
        clearCastStopGrace()
        if (castPresenceLostTimer) {
            clearTimeout(castPresenceLostTimer)
            castPresenceLostTimer = null
        }
        if (trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        if (castFfmpegProc) {
            try { castFfmpegProc.kill() } catch (e) {}
            castFfmpegProc = null
        }
        if (castState && castState.id) cancelProxyDownload(castState.id)
        const old = castState
        castState = null
        castNext = null
        castPreparing = null
        castRequestedAt = 0
        if (old) markCastQueuePlayed(old.sourceUri)
        if (reason === 'config-change' || reason === 'unload') {
            clearCastQueueRetention()
            castQueue = []
        } else {
            // 保留本次插播歷史 10 分鐘：頻繁切歌／短暫 Stop 後再投，
            // 不會把已收到的 queue 清空重記。
            scheduleCastQueueRetention()
        }
        touchCastQueue()
        if (old) {
            if (old.proxy) {
                setTimeout(() => castProxies.delete(old.id), 30000)
            } else {
                setTimeout(() => cleanupCastFile(old.id), 30000)
            }
        }
        if (dlnaRuntime && dlnaRuntime.renderer) {
            try { dlnaRuntime.renderer.reflectTransportState('STOPPED') } catch (e) {}
        }
        if (reason === 'unload') {
            broadcastPlaylistUpdate()
            return
        }
        if (hadCast) {
            broadcastPlaylistUpdate()
            setTimeout(() => {
                if (!isCasting) resumePlaylistAfterCast()
            }, delay == null ? 300 : delay)
        } else {
            broadcastPlaylistUpdate()
        }
    }

    function resumePlaylistAfterCast() {
        if (isCasting) return
        const saved = castSaved
        castSaved = null
        if (playlist.length === 0) {
            stopBroadcast()
            broadcastPlaylistUpdate()
            return
        }
        let idx = saved && Number.isInteger(saved.index) ? saved.index : 0
        if (saved && saved.track) {
            const found = playlist.indexOf(saved.track)
            if (found !== -1) idx = found
        }
        if (idx < 0 || idx >= playlist.length) idx = 0

        // 原歌單在插播期間繼續走自己的時間軸；不要從第一首 0 秒重播。
        let offset = saved && saved.wasBroadcasting ? (Number(saved.position) || 0) : 0
        if (saved && saved.wasBroadcasting) {
            offset += Math.max(0, (Date.now() - (saved.savedAt || Date.now())) / 1000)
        }
        let guard = 0
        while (guard++ < 10000) {
            const candidate = playlist[idx]
            const duration = candidate ?
                (candidate.duration || getCachedDuration(candidate.name) || DEFAULT_DURATION) : DEFAULT_DURATION
            if (duration > 0 && offset < duration) break
            offset = duration > 0 ? offset - duration : 0
            idx = (idx + 1) % playlist.length
        }
        currentIndex = idx
        isSwitching = false
        const track = playlist[idx]
        const duration = track ? (track.duration || getCachedDuration(track.name) || DEFAULT_DURATION) : DEFAULT_DURATION
        const position = Math.max(0, Math.min(offset, Math.max(0, duration - 0.5)))
        if (track) {
            doStartBroadcast(track, position)
            castLog('resumed playlist: ' + track.name + ' at ' + Math.round(position) + 's')
        } else {
            stopBroadcast()
        }
        broadcastPlaylistUpdate()
    }

    // ===== DLNA renderer handlers =====
    let castPending = null
    let castRequestedAt = 0

    function handleDlnaSetUri(uri, metadata) {
        if (!uri) return
        castControllerLost = false
        castRequestedAt = Date.now()
        if (castSuspended) cleanupSuspendedCast()
        // 收到新的 SetURI 立即清 grace：这是切歌，不是断开
        clearCastStopGrace()
        if (castResumeTimer) {
            clearTimeout(castResumeTimer)
            castResumeTimer = null
        }
        lastDlnaRequest = {
            kind: 'SetAVTransportURI',
            uri: String(uri).slice(0, 300),
            qplay: /^qplay:\/\//i.test(uri),
            at: Date.now()
        }
        if (/^qplay:\/\//i.test(uri)) {
            castLog('QPlay queue URI is not supported: ' + uri.slice(0, 80))
            return
        }
        castPending = { uri: uri, metadata: metadata || null, at: Date.now() }
        castQueueEntry(uri, metadata || null, 'queued')
        castLog('SetAVTransportURI: ' + uri.slice(0, 100))
        broadcastPlaylistUpdate()
    }

    function cleanupSuspendedCast() {
        if (castSuspendedTimer) {
            clearTimeout(castSuspendedTimer)
            castSuspendedTimer = null
        }
        const suspended = castSuspended
        castSuspended = null
        if (suspended) {
            if (suspended.proxy) {
                castProxies.delete(suspended.id)
            } else {
                cleanupCastFile(suspended.id)
            }
        }
    }

    function scheduleSuspendedCleanup() {
        if (castSuspendedTimer) clearTimeout(castSuspendedTimer)
        castSuspendedTimer = setTimeout(function() {
            castSuspendedTimer = null
            if (castSuspended) {
                castLog('suspended cast expired, cleaning up')
                cleanupSuspendedCast()
            }
        }, CAST_SUSPEND_TIMEOUT_MS)
    }

    function suspendCastForPause() {
        if (!isCasting || !castState || castState.ended || castState.paused) return
        const at = Math.min(castState.duration, (Date.now() - castState.startedAt) / 1000)
        castSuspended = Object.assign({}, castState, {
            paused: true,
            pausedAt: at,
            queue: castQueue.slice(),
            next: castNext
        })
        if (trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        if (castResumeTimer) {
            clearTimeout(castResumeTimer)
            castResumeTimer = null
        }
        clearCastStopGrace()
        if (castPresenceLostTimer) {
            clearTimeout(castPresenceLostTimer)
            castPresenceLostTimer = null
        }
        isCasting = false
        castState = null
        scheduleCastQueueRetention()
        castNext = null
        castPending = null
        castPresenceSeen = false
        // Pause 立即回到原本的播放清單；resume 時再恢復這個插播。
        resumePlaylistAfterCast()
        broadcastPlaylistUpdate()
        scheduleSuspendedCleanup()
        castLog('cast paused at ' + Math.round(at) + 's; restored original playlist')
    }

    function restoreSuspendedCast(startAtSec) {
        const suspended = castSuspended
        if (!suspended) return false
        castSuspended = null
        if (castSuspendedTimer) {
            clearTimeout(castSuspendedTimer)
            castSuspendedTimer = null
        }
        const at = suspended.live ? 0 : Math.max(0, Math.min(
            Number(startAtSec) || suspended.pausedAt || 0,
            Math.max(0, suspended.duration - 0.5)
        ))
        const savedDuration = currentTrack ?
            (currentTrack.duration || getCachedDuration(currentTrack.name) || DEFAULT_DURATION) : DEFAULT_DURATION
        let savedPosition = 0
        if (isBroadcasting && trackStartTime) {
            savedPosition = Math.max(0, (Date.now() - trackStartTime) / 1000)
            if (savedDuration > 0) savedPosition = savedPosition % savedDuration
        }
        castSaved = {
            index: currentIndex,
            track: currentTrack,
            wasBroadcasting: isBroadcasting,
            position: savedPosition,
            savedAt: Date.now()
        }
        castState = Object.assign({}, suspended, {
            paused: false,
            pausedAt: 0,
            ended: false,
            startedAt: Date.now() - at * 1000
        })
        isCasting = true
        isSwitching = false
        switchEpoch++
        currentIndex = -1
        castQueue = suspended.queue || []
        touchCastQueue()
        castNext = suspended.next || null
        castPending = null
        castPresenceSeen = !!(dlnaRuntime && dlnaRuntime.renderer && dlnaRuntime.renderer.subscriptions &&
            dlnaRuntime.renderer.subscriptions.size > 0)
        if (suspended.airplay) {
            for (const entry of castQueue) {
                if (entry.status === 'playing' || entry.status === 'next') entry.status = 'played'
            }
            let lastAirplay = null
            for (let i = castQueue.length - 1; i >= 0; i--) {
                if (castQueue[i].airplay) { lastAirplay = castQueue[i]; break }
            }
            if (lastAirplay) {
                lastAirplay.status = 'playing'
                lastAirplay.title = suspended.title
                lastAirplay.artist = suspended.artist || ''
                lastAirplay.duration = 0
                lastAirplay.addedAt = Date.now()
            } else {
                markCastQueuePlaying(suspended.sourceUri, suspended)
            }
        } else {
            markCastQueuePlaying(suspended.sourceUri, suspended)
        }
        const track = {
            name: suspended.title,
            fileName: '__cast__',
            url: '/~/plugins/music-broadcast/cast/' + suspended.id + '.mp3',
            duration: suspended.duration,
            cast: true,
            live: !!suspended.live,
            transcoding: !!suspended.transcoding,
            artist: suspended.artist,
            size: 0,
            mtime: null
        }
        doStartBroadcast(track, at)
        broadcastStartTime = castState.startedAt
        trackStartTime = castState.startedAt
        if (trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        if (!castState.live) {
            const remaining = Math.max(0, castState.duration - at)
            trackEndTimer = setTimeout(function() {
                trackEndTimer = null
                if (isBroadcasting && !isSwitching) handleCastTrackEnd()
            }, remaining * 1000 + 300)
        }
        if (dlnaRuntime && dlnaRuntime.renderer) {
            try { dlnaRuntime.renderer.reflectTransportState('PLAYING') } catch (e) {}
        }
        sendWS({
            type: 'castResume',
            startTime: castState.startedAt,
            elapsed: at,
            duration: castState.duration,
            live: !!castState.live,
            timestamp: Date.now()
        })
        broadcastPlaylistUpdate()
        castLog('cast resumed at ' + Math.round(at) + 's')
        return true
    }

    function handleDlnaPlay(uri, startAtSec) {
        const target = uri || (castPending && castPending.uri)
        if (!target) return
        castControllerLost = false
        if (!castRequestedAt) castRequestedAt = Date.now()
        if (castSuspended) {
            if (castSuspended.sourceUri === target) {
                restoreSuspendedCast(startAtSec || castSuspended.pausedAt || 0)
                return
            }
            cleanupSuspendedCast()
        }
        const metadata = castPending && castPending.uri === target ? castPending.metadata : null
        const isNewRequest = !!(castPending && castPending.uri === target &&
            (!castState || castPending.at > (castState.startedAt || 0) + 100))
        if (castResumeTimer) {
            clearTimeout(castResumeTimer)
            castResumeTimer = null
        }
        clearCastStopGrace()
        if (isCasting && castState && !castState.ended && castState.sourceUri === target && !isNewRequest) {
            if (castState.paused) handleDlnaResume()
            return
        }
        startCast(target, metadata, startAtSec || 0)
    }

    function handleDlnaPause() {
        castControllerLost = false
        suspendCastForPause()
    }

    function handleDlnaResume() {
        castControllerLost = false
        if (castSuspended) {
            restoreSuspendedCast(castSuspended.pausedAt)
            return
        }
        if (!isCasting || !castState || castState.ended || !castState.paused) return
        const at = castState.pausedAt || 0
        castState.startedAt = Date.now() - at * 1000
        castState.paused = false
        const remaining = Math.max(0, castState.duration - at)
        if (trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        trackEndTimer = setTimeout(() => {
            trackEndTimer = null
            if (isBroadcasting && !isSwitching) handleCastTrackEnd()
        }, remaining * 1000 + 300)
        sendWS({
            type: 'castResume',
            startTime: castState.startedAt,
            elapsed: at,
            duration: castState.duration,
            timestamp: Date.now()
        })
        castLog('cast resumed at ' + Math.round(at) + 's')
    }

    function handleDlnaStop() {
        if (castSuspended && !isCasting) {
            cleanupSuspendedCast()
            broadcastPlaylistUpdate()
            return
        }
        castPending = null
        if (castPreparing) cancelCastPreparation()

        if (isCasting && castState) {
            if (!castState.ended && !castState.live && !castState.paused) {
                // 手機 App 關閉時常常送 Stop。不要立刻切回原歌單，
                // 讓目前這首插播自然播完；下一個 SetURI 仍可隨時接手。
                castControllerLost = true
                castNext = null
                if (dlnaRuntime && dlnaRuntime.renderer) {
                    try { dlnaRuntime.renderer.reflectTransportState('STOPPED') } catch (e) {}
                }
                if (!trackEndTimer) {
                    const elapsed = Math.max(0, (Date.now() - castState.startedAt) / 1000)
                    const remaining = Math.max(0, castState.duration - elapsed)
                    trackEndTimer = setTimeout(() => {
                        trackEndTimer = null
                        if (isBroadcasting && !isSwitching) handleCastTrackEnd()
                    }, remaining * 1000 + 300)
                }
                castLog('controller Stop; keeping current cast until it ends')
                broadcastPlaylistUpdate()
                return
            }

            castNext = null
            if (!castState.ended) {
                castState.ended = true
                castState.endedAt = Date.now()
                if (trackEndTimer) {
                    clearTimeout(trackEndTimer)
                    trackEndTimer = null
                }
                if (dlnaRuntime && dlnaRuntime.renderer) {
                    try { dlnaRuntime.renderer.reflectTransportState('STOPPED') } catch (e) {}
                }
                sendWS({ type: 'castEnded', title: castState.title, timestamp: Date.now() })
                markCastQueuePlayed(castState.sourceUri)
                castLog('controller Stop: keep BROADCAST waiting for next track')
            }
            if (castFfmpegProc) {
                try { castFfmpegProc.kill() } catch (e) {}
                castFfmpegProc = null
            }
            cancelProxyDownload(castState.id)
            castState.transcoding = false
            castState.caching = false
            // Stop 可能是切歌，也可能是斷開投播；給 grace 讓下一首 SetURI 進來，
            // 沒有下一首就恢復原歌單。
            scheduleCastStopGrace()
            broadcastPlaylistUpdate()
            return
        }

        // 第一次投播還在準備階段就 Stop：沒有進入插播，原廣播不用動。
        if (dlnaRuntime && dlnaRuntime.renderer) {
            try { dlnaRuntime.renderer.reflectTransportState('STOPPED') } catch (e) {}
        }
        broadcastPlaylistUpdate()
    }

    function handleDlnaSeek(seconds) {
        if (castSuspended) {
            castSuspended.pausedAt = Math.max(0, Math.min(castSuspended.duration, Number(seconds) || 0))
            return
        }
        castControllerLost = false
        if (!isCasting || !castState || castState.ended || castState.live || castState.transcoding) return
        const target = Math.max(0, Math.min(castState.duration, Number(seconds) || 0))
        castState.startedAt = Date.now() - target * 1000
        castState.paused = false
        if (trackEndTimer) {
            clearTimeout(trackEndTimer)
            trackEndTimer = null
        }
        const remaining = Math.max(0, castState.duration - target)
        trackEndTimer = setTimeout(() => {
            trackEndTimer = null
            if (isBroadcasting && !isSwitching) handleCastTrackEnd()
        }, remaining * 1000 + 300)
        sendWS({
            type: 'castSeek',
            startTime: castState.startedAt,
            elapsed: target,
            duration: castState.duration,
            timestamp: Date.now()
        })
        castLog('cast seek to ' + Math.round(target) + 's')
    }

    function getCastPosition() {
        if (!castState) return { elapsed: 0, duration: 0 }
        const duration = castState.duration || 0
        let elapsed = castState.paused ? (castState.pausedAt || 0) : (Date.now() - castState.startedAt) / 1000
        if (duration > 0) elapsed = Math.min(elapsed, duration)
        return { elapsed: Math.max(0, elapsed), duration: duration }
    }

    // ========== SQ Sync ==========
    function startSQSync(playbackBase) {
        stopSQSync()
        sqEnabled = true
        sqPlaybackStartTime = playbackBase || Date.now()
        sqTotalDuration = currentTrack ? (currentTrack.duration || getCachedDuration(currentTrack.name) || DEFAULT_DURATION) : DEFAULT_DURATION

        const trackInfo = {
            id: getTrackHash(currentTrack),
            name: currentTrack?.name || '',
            fileName: currentTrack?.fileName || '',
            url: currentTrack ? (currentTrack.url || getAudioUrl(currentTrack.fileName || currentTrack.name)) : '',
            duration: sqTotalDuration,
            cast: !!(currentTrack && currentTrack.cast),
            live: !!(currentTrack && currentTrack.live),
            transcoding: !!(currentTrack && currentTrack.transcoding),
            artist: currentTrack?.artist || ''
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
            cast: trackInfo.cast,
            syncDelay: SYNC_DELAY,
            musicFolderLocal: MUSIC_LOCAL_PATH,
            trackStartTime: trackStartTime
        })

        for (const client of wsClients) {
            if (client.readyState === 1) {
                try { client.send(sqMsg) } catch (e) {}
            }
        }
        try { publishEvent(JSON.parse(sqMsg)) } catch (e) {}

        // 新曲前 2 秒用 50ms，之后回 100ms，让前端纠偏更快收敛
        sqFastUntil = Date.now() + 2000
        sqSyncIntervalMs = 50
        startSqInterval()
    }

    function startSqInterval() {
        if (sqBroadcastInterval) {
            clearInterval(sqBroadcastInterval)
            sqBroadcastInterval = null
        }
        sqBroadcastInterval = setInterval(() => {
            if (!isBroadcasting || wsClients.size === 0) return
            // 快速期结束，切回 100ms（只切一次）
            if (sqSyncIntervalMs === 50 && Date.now() > sqFastUntil) {
                sqSyncIntervalMs = 100
                startSqInterval()
                return
            }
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
        }, sqSyncIntervalMs)
    }

    function stopSQSync() {
        if (sqBroadcastInterval) {
            clearInterval(sqBroadcastInterval)
            sqBroadcastInterval = null
        }
        sqSyncIntervalMs = 100
        sqFastUntil = 0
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
                url: currentTrack.url || getAudioUrl(currentTrack.fileName || currentTrack.name),
                duration: sqTotalDuration,
                cast: !!(currentTrack && currentTrack.cast),
                transcoding: !!(currentTrack && currentTrack.transcoding),
                artist: currentTrack?.artist || ''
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
                cast: trackInfo.cast,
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
                } else if (msg.type === 'syncRequest') {
                    // 補發 sqInit：前端漏掉 sqInit / 重連後自愈，不必開關 Online
                    if (isBroadcasting && currentTrack) {
                        const trackInfo = {
                            id: getTrackHash(currentTrack),
                            name: currentTrack.name,
                            fileName: currentTrack.fileName || currentTrack.name,
                            url: currentTrack.url || getAudioUrl(currentTrack.fileName || currentTrack.name),
                            duration: sqTotalDuration,
                            cast: !!(currentTrack && currentTrack.cast),
                            transcoding: !!(currentTrack && currentTrack.transcoding),
                            artist: currentTrack?.artist || ''
                        }
                        const elapsed = Math.floor((Date.now() - broadcastStartTime) / 1000)
                        try {
                            ws.send(JSON.stringify({
                                type: 'sqInit',
                                enabled: sqEnabled,
                                playbackStartTime: sqPlaybackStartTime,
                                totalDuration: sqTotalDuration,
                                serverTime: Date.now(),
                                isPlaying: true,
                                track: trackInfo,
                                fileUrl: trackInfo.url,
                                cast: trackInfo.cast,
                                currentPosition: Math.min(elapsed, sqTotalDuration),
                                syncDelay: SYNC_DELAY,
                                musicFolderLocal: MUSIC_LOCAL_PATH,
                                trackStartTime: trackStartTime
                            }))
                        } catch (e) {}
                    }
                    broadcastPlaylistUpdateToClient(ws)
                } else if (msg.type === 'leave') {
                    // 只把自己從推播名單移除，不影響其他人與 cast
                    wsClients.delete(ws)
                    try { ws.close() } catch (e) {}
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

    function getStatePayload() {
        return {
            type: 'state',
            isBroadcasting: isBroadcasting,
            isCasting: isCasting,
            cast: getPublicCast(),
            currentIndex: currentIndex,
            currentTrack: currentTrack ? {
                id: getTrackHash(currentTrack),
                name: currentTrack.name,
                fileName: currentTrack.fileName || currentTrack.name,
                url: currentTrack.url || getAudioUrl(currentTrack.fileName || currentTrack.name),
                duration: currentTrack.duration || getCachedDuration(currentTrack.name) || DEFAULT_DURATION,
                cast: !!currentTrack.cast,
                live: !!currentTrack.live,
                transcoding: !!currentTrack.transcoding,
                artist: currentTrack.artist || ''
            } : null,
            playlistRevision: playlistRevision,
            castQueueRevision: castQueueRevision,
            castQueueSize: castQueue.length,
            serverTime: Date.now()
        }
    }

    function broadcastPlaylistUpdate() {
        publishEvent(getStatePayload())
        if (wsClients.size === 0) return
        const displayTracks = getDisplayTracks()
        const msg = JSON.stringify({
            type: 'playlistUpdate',
            tracks: displayTracks,
            currentIndex: currentIndex,
            isBroadcasting: isBroadcasting,
            isCasting: isCasting,
            cast: getPublicCast(),
            castQueue: castQueue,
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
            isCasting: isCasting,
            cast: getPublicCast(),
            castQueue: castQueue,
            totalTracks: playlist.length,
            musicFolderLocal: MUSIC_LOCAL_PATH,
            timestamp: Date.now()
        })
        try { ws.send(msg) } catch (e) {}
    }

    async function handleEvents(ctx) {
        ctx.set('Cache-Control', 'no-store')
        let since = parseInt(ctx.query && ctx.query.since, 10)
        if (!isFinite(since)) since = 0
        const build = function(reset) {
            return {
                revision: eventRevision,
                events: reset ? [] : eventBuffer.filter(function(ev) { return ev.revision > since }),
                reset: !!reset,
                serverTime: Date.now()
            }
        }
        if (ctx.method !== 'GET') {
            ctx.status = 405
            ctx.body = { error: 'Method not allowed' }
            return
        }
        if (since < 0) {
            ctx.body = { revision: eventRevision, events: [], reset: false, serverTime: Date.now() }
            ctx.status = 200
            return
        }
        if (since > eventRevision ||
            (eventBuffer.length && since < eventBuffer[0].revision - 1)) {
            ctx.body = build(true)
            ctx.status = 200
            return
        }
        if (eventRevision > since) {
            ctx.body = build(false)
            ctx.status = 200
            return
        }
        await new Promise(function(resolve) {
            let settled = false
            let timer = null
            const finish = function() {
                if (settled) return
                settled = true
                if (timer) {
                    clearTimeout(timer)
                    timer = null
                }
                eventWaiters.delete(finish)
                try { ctx.req.removeListener('close', finish) } catch (e) {}
                resolve()
            }
            eventWaiters.add(finish)
            timer = setTimeout(finish, 20000)
            try { ctx.req.once('close', finish) } catch (e) {}
        })
        if (ctx.res && ctx.res.writableEnded) return
        ctx.body = build(false)
        ctx.status = 200
    }

    async function handleCastQueue(ctx) {
        ctx.set('Cache-Control', 'no-store')
        if (ctx.method !== 'GET') {
            ctx.status = 405
            ctx.body = { error: 'Method not allowed' }
            return
        }
        const since = parseInt(ctx.query && ctx.query.since, 10)
        if (isFinite(since) && since === castQueueRevision) {
            ctx.body = { unchanged: true, revision: castQueueRevision, max: CAST_QUEUE_MAX, airplayMax: CAST_AIRPLAY_QUEUE_MAX }
            ctx.status = 200
            return
        }
        ctx.body = {
            revision: castQueueRevision,
            queue: castQueue,
            max: CAST_QUEUE_MAX,
            airplayMax: CAST_AIRPLAY_QUEUE_MAX,
            serverTime: Date.now()
        }
        ctx.status = 200
    }

    // ========== API Routes ==========
    async function handlePlaylist(ctx) {
        ctx.set('Cache-Control', 'no-store')
        if (ctx.method === 'GET') {
            const state = getStatePayload()
            const since = parseInt(ctx.query && ctx.query.since, 10)
            if (isFinite(since) && since === playlistRevision) {
                ctx.body = Object.assign({}, state, {
                    unchanged: true,
                    revision: playlistRevision,
                    total: playlist.length,
                    musicFolderLocal: MUSIC_LOCAL_PATH,
                    syncDelay: SYNC_DELAY
                })
                ctx.status = 200
                return
            }
            const compact = String((ctx.query && ctx.query.compact) || '') === '1'
            let tracks = getDisplayTracks()
            const total = tracks.length
            const offset = Math.max(parseInt(ctx.query && ctx.query.offset, 10) || 0, 0)
            const rawLimit = parseInt(ctx.query && ctx.query.limit, 10)
            const limit = isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : total
            if (offset > 0 || limit < total) {
                tracks = tracks.slice(offset, offset + limit)
            }
            if (compact) {
                tracks = tracks.map(function(t) {
                    return {
                        id: t.id,
                        name: t.name,
                        duration: t.duration,
                        index: t.index,
                        isCurrent: t.isCurrent,
                        isPlaying: t.isPlaying
                    }
                })
            }
            ctx.body = Object.assign({}, state, {
                tracks: tracks,
                currentIndex: currentIndex,
                currentTrack: state.currentTrack,
                total: total,
                offset: offset,
                limit: limit,
                hasMore: offset + tracks.length < total,
                revision: playlistRevision,
                musicFolderLocal: MUSIC_LOCAL_PATH,
                syncDelay: SYNC_DELAY
            })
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
            broadcastPlaylistUpdate()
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
        // 插播进行中，服务端硬性拒绝“中断型”操作，保证任何页面端都不能打断插播
        if (isCasting && (action === 'stop' || action === 'next' || action === 'shuffle' || action === 'start')) {
            ctx.status = 409
            ctx.body = { error: 'Cast in progress; cannot interrupt from web' }
            return
        }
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
                touchPlaylist()
                currentIndex = 0
                stopBroadcast()
                savePlaylist()
                broadcastPlaylistUpdate()
                ctx.body = { success: true }
                break
            case 'endCast':
                if (isCasting) finishCast('manual-end', 0)
                broadcastPlaylistUpdate()
                ctx.body = { success: true }
                break
            case 'refresh':
                await refreshPlaylist()
                broadcastPlaylistUpdate()
                ctx.body = { success: true, count: playlist.length }
                break
            default:
                ctx.status = 400
                ctx.body = { error: 'Unknown action' }
        }
        ctx.status = 200
    }

    async function handleStatus(ctx) {
        ctx.set('Cache-Control', 'no-store')
        const trackInfo = currentTrack ? {
            id: getTrackHash(currentTrack),
            name: currentTrack.name,
            fileName: currentTrack.fileName || currentTrack.name,
            url: currentTrack.url || getAudioUrl(currentTrack.fileName || currentTrack.name),
            duration: currentTrack.duration || getCachedDuration(currentTrack.name) || DEFAULT_DURATION,
            cast: !!currentTrack.cast,
            live: !!currentTrack.live,
            transcoding: !!currentTrack.transcoding,
            artist: currentTrack.artist || ''
        } : null
        const elapsed = isBroadcasting && broadcastStartTime ?
            Math.floor((Date.now() - broadcastStartTime) / 1000) : 0
        const since = parseInt(ctx.query && ctx.query.since, 10)
        if (isFinite(since) && since === eventRevision) {
            // 狀態沒有結構性變化：只回位置與目前的 cast 小物件，不再重傳完整狀態。
            ctx.body = {
                seq: eventRevision,
                unchanged: true,
                isBroadcasting: isBroadcasting,
                isCasting: isCasting,
                cast: getPublicCast(),
                currentTrack: trackInfo,
                elapsed: elapsed,
                totalDuration: trackInfo ? trackInfo.duration : DEFAULT_DURATION,
                serverTime: Date.now()
            }
            ctx.status = 200
            return
        }
        ctx.body = {
            seq: eventRevision,
            isBroadcasting: isBroadcasting,
            isCasting: isCasting,
            cast: getPublicCast(),
            castQueueRevision: castQueueRevision,
            castQueueSize: castQueue.length,
            playlistRevision: playlistRevision,
            eventRevision: eventRevision,
            castSubscribers: (dlnaRuntime && dlnaRuntime.renderer && dlnaRuntime.renderer.subscriptions) ? dlnaRuntime.renderer.subscriptions.size : 0,
            castPresenceSeen: castPresenceSeen,
            castSuspended: !!castSuspended,
            castSuspendedAt: castSuspended ? castSuspended.pausedAt : null,
            lastDlnaRequest: lastDlnaRequest,
            castLastError: castLastError,
            castPreparing: castPreparing ? { title: castPreparing.title, uri: castPreparing.uri } : null,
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

    // ========== 闊抽娴?endpoint (鏀寔 Range) ==========
    async function handleAudio(ctx) {
        const prefix = '/~/plugins/music-broadcast/audio/'
        if (!ctx.path.startsWith(prefix)) return

        const relative = decodeURIComponent(ctx.path.slice(prefix.length))
        
        if (!MUSIC_LOCAL_PATH || !existsSync(MUSIC_LOCAL_PATH)) {
            ctx.status = 404
            ctx.body = { error: 'Music folder not configured' }
            return
        }

        // 璺緞绌胯秺闃叉姢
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
        
        // MIME 绫诲瀷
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

        // Range 璇锋眰澶勭悊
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

    // ========== 鎻掓挱闊抽牷 endpoint ==========
    async function proxyCastAudio(ctx, entry) {
        if (typeof fetch !== 'function') {
            ctx.status = 502
            ctx.body = { error: 'Proxy unavailable' }
            return
        }
        const headers = castFetchHeaders(entry.url)
        if (!entry.live && ctx.headers.range) headers.Range = ctx.headers.range
        let res
        try {
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 15000)
            res = await fetch(entry.url, {
                method: ctx.method === 'HEAD' ? 'HEAD' : 'GET',
                headers: headers,
                redirect: 'follow',
                signal: controller.signal
            })
            clearTimeout(timer)
        } catch (e) {
            castLog('proxy fetch failed: ' + (e && e.message ? e.message : e))
            ctx.status = 502
            ctx.body = { error: 'Cast source unavailable' }
            return
        }
        if (!res.ok && res.status !== 206) {
            castLog('proxy source status ' + res.status)
            ctx.status = res.status === 416 ? 416 : 502
            ctx.body = { error: 'Cast source ' + res.status }
            return
        }
        ctx.status = entry.live ? 200 : res.status
        const sourceType = res.headers.get('content-type') || ''
        ctx.type = /audio|video|octet-stream/i.test(sourceType) ? sourceType : (entry.contentType || 'audio/mpeg')
        const len = res.headers.get('content-length')
        const range = res.headers.get('content-range')
        if (len && !entry.live) ctx.set('Content-Length', len)
        if (range && !entry.live) ctx.set('Content-Range', range)
        ctx.set('Accept-Ranges', entry.live ? 'none' : (res.headers.get('accept-ranges') || 'bytes'))
        ctx.set('Cache-Control', 'no-cache')
        if (ctx.method === 'HEAD') {
            try { await res.body?.cancel() } catch (e) {}
            return
        }
        if (!res.body) {
            ctx.body = Buffer.alloc(0)
            return
        }
        const { Readable } = api.require('stream')
        const stream = Readable.fromWeb(res.body)
        stream.on('error', function () {})
        ctx.body = stream
    }

    async function waitForFileSize(file, minSize, timeoutMs) {
        const started = Date.now()
        while (Date.now() - started < timeoutMs) {
            try {
                if (existsSync(file) && statSync(file).size >= minSize) return true
            } catch (e) {}
            await new Promise(function(resolve) { setTimeout(resolve, 100) })
        }
        return false
    }

    function createGrowingReadStream(file, start, end, isGrowing) {
        const { Readable } = api.require('stream')
        async function* reader() {
            let fh = null
            let pos = start
            try {
                fh = await fsPromises.open(file, 'r')
                const buf = Buffer.alloc(64 * 1024)
                while (true) {
                    if (end != null && pos > end) break
                    const want = end != null ? Math.min(buf.length, end - pos + 1) : buf.length
                    const result = await fh.read(buf, 0, want, pos)
                    if (result.bytesRead > 0) {
                        pos += result.bytesRead
                        yield Buffer.from(buf.subarray(0, result.bytesRead))
                        continue
                    }
                    if (isGrowing()) {
                        await new Promise(function(resolve) { setTimeout(resolve, 100) })
                        continue
                    }
                    break
                }
            } catch (e) {
                castLog('growing read error: ' + (e && e.message ? e.message : e))
            } finally {
                if (fh) {
                    try { await fh.close() } catch (e) {}
                }
            }
        }
        return Readable.from(reader())
    }

    async function handleCastAudio(ctx) {
        const prefix = '/~/plugins/music-broadcast/cast/'
        if (!ctx.path.startsWith(prefix)) return

        const relative = decodeURIComponent(ctx.path.slice(prefix.length))
        const match = /^([a-f0-9]{16})\.mp3$/i.exec(relative)
        if (!match) {
            ctx.status = 404
            ctx.body = { error: 'Cast not found' }
            return
        }
        const id = match[1]
        const proxy = castProxies.get(id)
        if (proxy) {
            await proxyCastAudio(ctx, proxy)
            return
        }
        const file = castFiles.get(id) || (castState && castState.id === id ? castState.file : null)
        if (!file || !existsSync(file)) {
            ctx.status = 404
            ctx.body = { error: 'Cast not found' }
            return
        }

        let stat = await fs.stat(file)
        let size = stat.size
        if (!size) {
            ctx.status = 404
            ctx.body = { error: 'Cast not ready' }
            return
        }

        ctx.type = castFileTypes.get(id) || 'audio/mpeg'
        ctx.set('Cache-Control', 'no-cache')
        const growing = function() {
            return !!(castState && castState.id === id && (castState.transcoding || castState.caching))
        }
        const range = ctx.headers.range
        if (!range) {
            if (growing()) {
                ctx.status = 200
                ctx.set('Accept-Ranges', 'bytes')
                ctx.body = createGrowingReadStream(file, 0, null, growing)
            } else {
                ctx.set('Accept-Ranges', 'bytes')
                ctx.set('Content-Length', size)
                ctx.body = createReadStream(file)
            }
            return
        }

        const parts = range.replace(/bytes=/, '').split('-')
        let start = parseInt(parts[0], 10)
        const hasEnd = !!parts[1]
        let end = hasEnd ? parseInt(parts[1], 10) : size - 1
        if (!isFinite(start) || start < 0) start = 0

        if (start >= size && growing()) {
            await waitForFileSize(file, start + 1, 8000)
            stat = await fs.stat(file)
            size = stat.size
        }
        if (start >= size) {
            ctx.status = 416
            ctx.set('Content-Range', `bytes */${size}`)
            return
        }
        // 只有 open-ended（bytes=N-）才跟著成長；明確結尾的探測請求保持正常 206。
        if (!hasEnd && start === 0 && growing()) {
            ctx.status = 200
            ctx.set('Accept-Ranges', 'bytes')
            ctx.body = createGrowingReadStream(file, 0, null, growing)
        } else {
            const safeEnd = Math.min(isFinite(end) ? end : size - 1, size - 1)
            ctx.status = 206
            ctx.set('Content-Range', `bytes ${start}-${safeEnd}/${size}`)
            ctx.set('Accept-Ranges', 'bytes')
            ctx.set('Content-Length', safeEnd - start + 1)
            ctx.body = createReadStream(file, { start: start, end: safeEnd })
        }
    }

    // ========== 閰嶇疆鍙樺寲鐩戝惉 ==========
    function checkConfigChanges() {
        const newLocalPath = api.getConfig('musicFolderLocal') || ''
        if (newLocalPath !== MUSIC_LOCAL_PATH) {
            if (DEBUG) api.log('[Music] Config changed: ' + newLocalPath)
            
            // 璺緞鏀瑰彉鏃讹紝娓呯┖鏃х殑缂撳瓨
            durationCache = {}
            // 鍒犻櫎鏃х殑 duration_cache.json 鏂囦欢
            try {
                if (existsSync(durationCacheFile)) {
                    unlinkSync(durationCacheFile)
                    if (DEBUG) api.log('[Music] Removed old duration cache file')
                }
            } catch (e) {}
            
            // 娓呯┖ playlist
            isScanningComplete = false
            playlist = []
            originalPlaylist = []
            touchPlaylist()
            currentIndex = 0
            currentTrack = null
            if (isCasting) finishCast('config-change', 0)
            stopBroadcast()
            
            // 鍒犻櫎鏃х殑 playlist 鏂囦欢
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

    // ========== DLNA / UPnP ==========
    function getLanIp() {
        const candidates = []
        try {
            const nets = os.networkInterfaces()
            for (const name of Object.keys(nets)) {
                for (const net of nets[name] || []) {
                    if (!net || net.internal) continue
                    if (net.family !== 'IPv4' && net.family !== 4) continue
                    const address = net.address
                    if (!address || address.indexOf('169.254.') === 0) continue
                    let score = 1
                    if (address.indexOf('192.168.') === 0) score = 3
                    else if (address.indexOf('10.') === 0) score = 2
                    else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score = 2
                    candidates.push({ address: address, score: score })
                }
            }
        } catch (e) {}
        candidates.sort((a, b) => b.score - a.score)
        return candidates.length ? candidates[0].address : '127.0.0.1'
    }

    function getMachineFingerprint() {
        try {
            const macs = []
            const nets = os.networkInterfaces()
            for (const name of Object.keys(nets)) {
                for (const item of (nets[name] || [])) {
                    if (!item.internal && item.mac && item.mac !== '00:00:00:00:00:00') {
                        macs.push(String(item.mac).toLowerCase())
                    }
                }
            }
            macs.sort()
            const raw = [os.hostname(), macs.join(','), process.platform].join('|')
            return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32)
        } catch (e) {
            return crypto.createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 32)
        }
    }

    function getDlnaUdn() {
        const udnFile = path.join(storage, 'dlna-udn.txt')
        const identityFile = path.join(storage, 'dlna-identity.json')
        const fingerprint = getMachineFingerprint()
        try {
            if (existsSync(identityFile)) {
                const identity = JSON.parse(String(readFileSync(identityFile, 'utf8')))
                if (identity && identity.fingerprint === fingerprint &&
                    /^uuid:[a-f0-9-]{36}$/i.test(String(identity.udn || ''))) {
                    return identity.udn
                }
            }
        } catch (e) {}
        // 不沿用舊的 dlna-udn.txt：它可能是整個插件資料夾複製過來的，
        // 兩台機器會拿到同一個 UDN，QQ 音樂就只會顯示/控制其中一台。
        const value = 'uuid:' + crypto.randomUUID()
        try {
            writeFileSync(identityFile, JSON.stringify({
                udn: value,
                fingerprint: fingerprint,
                createdAt: new Date().toISOString()
            }, null, 2))
            writeFileSync(udnFile, value)
        } catch (e) {}
        return value
    }

    function getDlnaSerial() {
        return getMachineFingerprint().slice(0, 12).toUpperCase()
    }

    function injectQPlayTags(xml) {
        if (!xml || xml.indexOf('X_QPlay_SoftwareCapability') !== -1) return xml
        const extra = '<iconList><icon><mimetype>image/png</mimetype><width>48</width><height>48</height><depth>24</depth><url>/dlna/icon.png</url></icon></iconList>' +
            '<dlna:X_DLNACAP xmlns:dlna="urn:schemas-dlna-org:device-1-0">audio-only</dlna:X_DLNACAP>' +
            '<qq:X_QPlay_SoftwareCapability xmlns:qq="http://www.tencent.com">QPlay:2</qq:X_QPlay_SoftwareCapability>'
        return xml.replace('</device>', extra + '</device>')
    }

    async function startDlna() {
        if (!DLNA_ENABLED) return
        if (!ffmpegPath) {
            castLog('DLNA disabled: ffmpeg not found')
            return
        }
        let lib
        try {
            lib = require('./public/lib/node-upnp')
        } catch (e) {
            castLog('Failed to load node-upnp: ' + (e && e.message ? e.message : e))
            return
        }

        const http = api.require('http')
        const ip = getLanIp()
        const baseUrl = 'http://' + ip + ':' + DLNA_PORT + '/dlna'
        const udn = getDlnaUdn()
        const logger = {
            info: function (msg, extra) { if (DEBUG) castLog('upnp info: ' + msg) },
            warn: function (msg, extra) { if (DEBUG) castLog('upnp warn: ' + msg) },
            error: function (msg, extra) { castLog('upnp error: ' + msg) }
        }

        try {
            const renderer = new lib.UpnpMediaRenderer({
                udn: udn,
                friendlyName: () => DLNA_NAME,
                baseUrl: () => baseUrl,
                subscriptionTimeoutSec: CAST_PRESENCE_TIMEOUT_SEC,
                identity: {
                    manufacturer: 'HFS',
                    manufacturerUrl: 'https://github.com/rejetto/hfs',
                    modelName: 'AudioLab-Borcast',
                    modelDescription: 'HFS Audio-only DLNA Speaker',
                    modelNumber: '2.4',
                    serialNumber: getDlnaSerial()
                },
                handler: {
                    onSetUri: function (uri, metadata) { handleDlnaSetUri(uri, metadata) },
                    onPlay: function (uri, startAtSec) { handleDlnaPlay(uri, startAtSec) },
                    onPause: function () { handleDlnaPause() },
                    onResume: function () { handleDlnaResume() },
                    onStop: function () { handleDlnaStop() },
                    onSeek: function (seconds) { handleDlnaSeek(seconds) },
                    getPosition: function () { return getCastPosition() }
                },
                logger: logger
            })

            const originalDeviceXml = renderer.deviceXml.bind(renderer)
            renderer.deviceXml = function () {
                return injectQPlayTags(originalDeviceXml())
            }

            const originalSetNext = renderer.actSetNextUri.bind(renderer)
            renderer.actSetNextUri = function (res, body) {
                try {
                    const nextUri = lib.extractTag(body, 'NextURI') || ''
                    const nextMetaRaw = lib.extractTag(body, 'NextURIMetaData') || ''
                    const nextMeta = nextMetaRaw ? lib.parseDidlObject(nextMetaRaw) : null
                    if (nextUri) {
                        castNext = { uri: nextUri, meta: nextMeta, at: Date.now() }
                        markCastQueueNext(nextUri, nextMeta)
                        castLog('SetNextAVTransportURI: ' + nextUri.slice(0, 100))
                        broadcastPlaylistUpdate()
                        if (isCasting && castState && castState.ended) maybeStartNextCast()
                    }
                } catch (e) {}
                return originalSetNext(res, body)
            }

            const server = http.createServer(function (req, res) {
                let pathname = ''
                try {
                    pathname = new URL(req.url, 'http://localhost').pathname
                } catch (e) {
                    res.writeHead(400)
                    res.end('bad request')
                    return
                }
                let sub = ''
                if (pathname === '/dlna/device.xml') sub = 'device.xml'
                else if (pathname.indexOf('/dlna/') === 0) sub = pathname.slice('/dlna/'.length)
                if (sub === 'icon.png') {
                    const iconFile = path.join(__dirname, 'public', 'dlna-speaker.png')
                    if (existsSync(iconFile)) {
                        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' })
                        createReadStream(iconFile).pipe(res)
                    } else {
                        res.writeHead(404)
                        res.end('not-found')
                    }
                    return
                }
                if (!sub) {
                    res.writeHead(404)
                    res.end('not-found')
                    return
                }
                Promise.resolve(renderer.handle(req, res, sub)).catch(function (e) {
                    if (DEBUG) castLog('dlna http error: ' + (e && e.message ? e.message : e))
                    try { res.writeHead(500); res.end('error') } catch (e2) {}
                })
            })

            await new Promise(function (resolve, reject) {
                let done = false
                server.once('error', function (e) { if (!done) { done = true; reject(e) } })
                server.listen(DLNA_PORT, '0.0.0.0', function () {
                    if (done) return
                    done = true
                    server.removeAllListeners('error')
                    server.on('error', function (e) { if (DEBUG) castLog('dlna server error: ' + e.message) })
                    resolve()
                })
            })

            const ssdp = new lib.SsdpAdvertiser({
                serverHeader: 'Windows/10 UPnP/1.0 HFS-Radio/2.2',
                logger: logger
            })
            ssdp.addDevice({
                udn: renderer.udn,
                deviceType: renderer.deviceTypeAndServices().deviceType,
                serviceTypes: renderer.deviceTypeAndServices().serviceTypes,
                location: () => baseUrl + '/device.xml'
            })
            await ssdp.start()

            dlnaRuntime = {
                server: server,
                ssdp: ssdp,
                renderer: renderer,
                baseUrl: baseUrl,
                ip: ip
            }
            castLog('DLNA renderer ready at ' + baseUrl + ' (' + DLNA_NAME + ')')
        } catch (e) {
            castLog('DLNA start failed: ' + (e && e.message ? e.message : e))
            try { if (dlnaRuntime && dlnaRuntime.server) dlnaRuntime.server.close() } catch (e2) {}
            dlnaRuntime = null
        }
    }

    async function stopDlna() {
        const runtime = dlnaRuntime
        dlnaRuntime = null
        if (!runtime) return
        try { if (runtime.ssdp) await runtime.ssdp.stop() } catch (e) {}
        try { if (runtime.renderer) runtime.renderer.dispose() } catch (e) {}
        try { if (runtime.server) runtime.server.close() } catch (e) {}
    }

    // ========== Init ==========
    ffmpegPath = findFfmpeg()
    ffprobePath = findFfprobe()
    cleanupOldCastFiles()
    if (ffmpegPath && DEBUG) api.log('[Music] ffmpeg found: ' + ffmpegPath)
    if (ffprobePath && DEBUG) api.log('[Music] ffprobe found: ' + ffprobePath)
    if (!ffmpegPath && DEBUG) api.log('[Music] WARNING: ffmpeg not found! Using default duration (180s).')

    // 鍔犺浇缂撳瓨鏃跺凡缁忎細楠岃瘉璺緞
    await loadDurationCache()

    // 妫€鏌?playlist 鏂囦欢涓殑璺緞鏄惁鍖归厤
    let playlistPathMatches = false
    try {
        if (existsSync(playlistFile)) {
            const data = await fs.readFile(playlistFile, 'utf-8')
            const parsed = JSON.parse(data)
            if (parsed.musicLocalPath === MUSIC_LOCAL_PATH) {
                playlistPathMatches = true
            } else if (parsed.musicLocalPath) {
                // 璺緞涓嶅尮閰嶏紝鍒犻櫎鏃ф枃浠?
                if (DEBUG) api.log('[Music] Playlist path mismatch, deleting old file')
                unlinkSync(playlistFile)
            }
        }
    } catch (e) {}

    // 鍙湁褰撹矾寰勫尮閰嶆椂鎵嶅皾璇曞姞杞?playlist
    if (playlistPathMatches) {
        try {
            if (existsSync(playlistFile)) {
                const data = await fs.readFile(playlistFile, 'utf-8')
                const parsed = JSON.parse(data)
                if (parsed.tracks && parsed.tracks.length > 0) {
                    originalPlaylist = parsed.tracks
                    playlist = shuffleArray([...originalPlaylist])
                    touchPlaylist()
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

    // 濡傛灉缂撳瓨鏃犳晥鎴栬矾寰勪笉鍖归厤锛岄噸鏂版壂鎻?
    if (!playlistPathMatches || playlist.length === 0) {
        await refreshPlaylist()
    }

    // Do not block plugin registration on this 1.5s port probe: HFS only exposes
    // frontend_js for running plugins, so a blocking wait here makes the header
    // button disappear when the page is opened during/after a server restart.
    setTimeout(async () => {
        try { isWsPortInUse = await checkPortInUse(WS_PORT) } catch (e) {}
    }, 1500)

    if (DEBUG) {
        api.log('[Music] === Configuration ===')
        api.log('[Music] Local Path: ' + (MUSIC_LOCAL_PATH || 'not configured'))
        api.log('[Music] Port: ' + WS_PORT)
        api.log('[Music] Playlist: ' + playlist.length + ' tracks')
        api.log('[Music] Cached durations: ' + Object.keys(durationCache).length)
        api.log('[Music] === Ready ===')
    }

    // 鍚姩 DLNA renderer锛堝け鏁椾笉褰遍熆鍘熸湰寤ｆ挱锛?
    await startDlna()
    castPresenceTimer = setInterval(checkCastPresence, 5000)
    castPresenceTimer.unref?.()

    // 鑷姩鎾斁绗竴棣栨瓕
    if (playlist.length > 0) {
        const firstTrack = playlist[currentIndex >= 0 && currentIndex < playlist.length ? currentIndex : 0]
        if (firstTrack) {
            // 棰勫垎鏋愮涓€棣栨瓕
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

    // 瀹氭椂妫€鏌ラ厤缃彉鍖?
    api.setInterval(checkConfigChanges, 10000)
    api.setInterval(cleanupOldCastFiles, 10 * 60 * 1000)

    // 娓呯悊鏂紑鐨勫鎴风
    api.setInterval(() => {
        for (const client of wsClients) {
            if (client.readyState !== 1) wsClients.delete(client)
        }
    }, 30000)

    return {
        async middleware(ctx) {
            const p = ctx.path

            // 闊抽牷娴?(鍎厛鍖归厤)
            if (p.startsWith('/~/plugins/music-broadcast/audio/')) {
                await handleAudio(ctx)
                return
            }

            // 鎻掓挱闊抽牷
            if (p.startsWith('/~/plugins/music-broadcast/cast/')) {
                await handleCastAudio(ctx)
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

            // 鎾斁鍒楄〃
            if (p === '/~/api/music/playlist') {
                await handlePlaylist(ctx)
                return
            }

            // 即時事件長輪詢（取代目前無法送達頁面的外部 WebSocket）
            if (p === '/~/api/music/events' && ctx.method === 'GET') {
                await handleEvents(ctx)
                return
            }

            // 插播佇列：只取增量，不塞進 status/playlist
            if (p === '/~/api/music/cast/queue' && ctx.method === 'GET') {
                await handleCastQueue(ctx)
                return
            }

            // 騫挎挱鎺у埗
            if (p === '/~/api/music/broadcast' && ctx.method === 'POST') {
                await handleBroadcastControl(ctx)
                return
            }

            // 立即結束插播（不依賴 request body，讓電影也能馬上恢復原歌單）
            if (p === '/~/api/music/cast/end' && ctx.method === 'POST') {
                const username = getCurrentUsername(ctx)
                if (username !== 'admin') {
                    ctx.status = 403
                    ctx.body = { error: 'Admin required' }
                    return
                }
                if (isCasting) finishCast('manual-end', 0)
                broadcastPlaylistUpdate()
                ctx.body = { success: true }
                return
            }

            // 鐘舵€?
            if (p === '/~/api/music/status') {
                await handleStatus(ctx)
                return
            }
        },
        unload: function() {
            finishCast('unload', 0)
            stopBroadcast()
            stopSQSync()
            if (trackEndTimer) { clearTimeout(trackEndTimer); trackEndTimer = null }
            if (castResumeTimer) { clearTimeout(castResumeTimer); castResumeTimer = null }
            clearCastStopGrace()
            if (castPresenceTimer) { clearInterval(castPresenceTimer); castPresenceTimer = null }
            if (castPresenceLostTimer) { clearTimeout(castPresenceLostTimer); castPresenceLostTimer = null }
            cleanupSuspendedCast()
            if (analysisTimer) { clearTimeout(analysisTimer); analysisTimer = null }
            if (castFfmpegProc) { try { castFfmpegProc.kill() } catch (e) {} castFfmpegProc = null }
            void stopDlna()
            wsClients.clear()
            if (DEBUG) api.log('[Music] Plugin unloaded')
        }
    }
}
