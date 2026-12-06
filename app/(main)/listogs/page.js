'use client';
import React, { useState, useEffect, useMemo, Suspense, useContext, useCallback, useRef } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import io from 'socket.io-client';
import VideoTable from './Table';
import { ColorContext } from '../ColorContext';
import YouTubeAuth from '../YouTubeAuth/YouTubeAuth';
import YouTubePlaylistPicker from '../YouTubeAuth/YouTubePlaylistPicker';
import YouTubeAddVideosControls from '../YouTubeAuth/YouTubeAddVideosControls';
import { SectionTitle } from '../YouTubeAuth/youtubeUi';
import { readTally, writeTally, clearTally, RunningTally } from '../YouTubeAuth/youtubePushProgress';

// YouTube appends each insert, so adding in list order gives this stacking.
const ORDER_OPTIONS = [
  { value: 'table', label: 'Same as the Videos table (first video on top)' },
  { value: 'reversed', label: 'Reversed (last video on top)' },
];

const listogsTallyKey = playlistId => `listogs:push:${playlistId}`;
const EMPTY_TALLY = { statuses: {}, updatedAt: null };

// Helper to flatten videoData object to array with deduplication
function flattenVideoData(videoData) {
  const rows = [];
  const seenVideoIds = new Set();
  
  if (!videoData) return rows;
  
  Object.values(videoData).forEach(releaseObj => {
    if (Array.isArray(releaseObj)) {
      releaseObj.forEach(video => {
        // Only add if we haven't seen this videoId before
        if (video && video.videoId && !seenVideoIds.has(video.videoId)) {
          seenVideoIds.add(video.videoId);
          rows.push(video);
        } else if (video && !video.videoId) {
          // Include videos without videoId (shouldn't happen but be safe)
          rows.push(video);
        }
      });
    } else if (releaseObj && typeof releaseObj === 'object') {
      Object.values(releaseObj).forEach(video => {
        // Only add if we haven't seen this videoId before
        if (video && video.videoId && !seenVideoIds.has(video.videoId)) {
          seenVideoIds.add(video.videoId);
          rows.push(video);
        } else if (video && !video.videoId) {
          // Include videos without videoId (shouldn't happen but be safe)
          rows.push(video);
        }
      });
    }
  });
  
  return rows;
}

// Helper to get all unique video IDs from results
function getAllVideoIds(videoData) {
  const ids = [];
  const seenVideoIds = new Set();
  
  if (!videoData) return ids;
  
  Object.values(videoData).forEach(releaseObj => {
    if (Array.isArray(releaseObj)) {
      releaseObj.forEach(video => {
        if (video && video.videoId && !seenVideoIds.has(video.videoId)) {
          seenVideoIds.add(video.videoId);
          ids.push(video.videoId);
        }
      });
    } else if (releaseObj && typeof releaseObj === 'object') {
      Object.values(releaseObj).forEach(video => {
        if (video && video.videoId && !seenVideoIds.has(video.videoId)) {
          seenVideoIds.add(video.videoId);
          ids.push(video.videoId);
        }
      });
    }
  });
  
  return ids;
}

// Discogs artist-page section/subsection taxonomy (mirrors the server). The
// pre-search tree lets you pick exactly which sections/subsections to fetch;
// leaf keys are "Section/Subsection". Labels & masters have no roles, so they
// only expose the format subsections under a single "Releases" section.
const FORMAT_SUBSECTIONS = ['Albums', 'Singles & EPs', 'Compilations', 'Mixes', 'Videos', 'Miscellaneous'];
const CREDIT_SUBSECTIONS = ['Remix', 'Vocal', 'Instruments & Performance', 'Writing & Arrangement', 'Featuring & Presenting', 'Conducting & Leading', 'Production', 'DJ Mix', 'Technical', 'Visual', 'Acting, Literary & Spoken', 'Management'];
const ARTIST_TAXONOMY = [
  { section: 'Releases', subs: FORMAT_SUBSECTIONS },
  { section: 'Appearances', subs: FORMAT_SUBSECTIONS },
  { section: 'Unofficial', subs: FORMAT_SUBSECTIONS },
  { section: 'Credits', subs: CREDIT_SUBSECTIONS },
];
const RELEASE_TAXONOMY = [{ section: 'Releases', subs: FORMAT_SUBSECTIONS }];
function taxonomyFor(type) {
  return type === 'artist' ? ARTIST_TAXONOMY : RELEASE_TAXONOMY;
}
function allCategoryKeys(taxonomy) {
  return taxonomy.flatMap(s => s.subs.map(sub => `${s.section}/${sub}`));
}

// Listogs version + changelog. Bump LISTOGS_VERSION and prepend an entry when
// shipping user-facing changes; the newest entry drives the "NEW" badge.
const LISTOGS_VERSION = '1.1.0';
const LISTOGS_CHANGELOG = [
  {
    version: '1.1.0',
    date: 'July 2026',
    changes: [
      'Filter what gets fetched: pick which artist roles to include (Main, Appearances, Track appearances, Credits, Unofficial) before searching.',
      'De-select release types (e.g. Compilation) so they’re never added to the playlist.',
      'New “Artist Role” column and filter in the results table.',
      'More accurate release-type detection — compilations are no longer mislabeled as albums.',
    ],
  },
];

// Pure URL/bracket-code -> { type, id } detection (same rules as the input
// handler). Used to re-derive the type when restoring a saved input.
function detectDiscogsInput(value) {
  const v = String(value || '').trim();
  const patterns = [
    [/discogs\.com\/(?:[a-z]{2}\/)?artist\/(\d+)/i, 'artist'],
    [/discogs\.com\/(?:[a-z]{2}\/)?label\/(\d+)/i, 'label'],
    [/discogs\.com\/(?:[a-z]{2}\/)?master\/(\d+)/i, 'master'],
    [/discogs\.com\/(?:[a-z]{2}\/)?release\/(\d+)/i, 'release'],
    [/discogs\.com\/(?:[a-z]{2}\/)?lists\/[^\/]+\/(\d+)/i, 'list'],
    [/discogs\.com\/(?:[a-z]{2}\/)?lists\/(\d+)/i, 'list'],
    [/^\[a(\d+)\]$/, 'artist'],
    [/^\[l(\d+)\]$/, 'label'],
    [/^\[r(\d+)\]$/, 'release'],
    [/^\[m(\d+)\]$/, 'master'],
  ];
  for (const [re, type] of patterns) {
    const m = v.match(re);
    if (m && m[1]) return { type, id: m[1] };
  }
  return null;
}

// Live countdown shown while the server is waiting out a Discogs 429.
// `localRetryAt` is stamped on receipt (client clock) so server/client clock
// skew can't distort the countdown.
function DiscogsRateLimitNotice({ rateLimit, t, darkMode }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  if (!rateLimit) return null;
  const waitMs = Math.max(1, rateLimit.waitMs || 1);
  const remainingMs = Math.max(0, (rateLimit.localRetryAt || 0) - now);
  const remainingSec = Math.ceil(remainingMs / 1000);
  const pct = Math.min(100, ((waitMs - remainingMs) / waitMs) * 100);
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        marginTop: 12,
        padding: '10px 12px',
        background: t.warnBg,
        border: `1px solid ${darkMode ? '#665a20' : '#ffeaa7'}`,
        borderRadius: 6,
        color: t.text,
        fontSize: 13,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 600 }}>
          ⏳ Discogs rate limit reached
        </span>
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>
          {remainingSec > 0 ? `Next retry in ${remainingSec}s` : 'Retrying now…'}
        </span>
      </div>
      <div style={{ marginTop: 4, opacity: 0.85 }}>
        Retry attempt {rateLimit.attempt || 1}. The search will resume automatically, so there&apos;s nothing to do and no progress is lost. Discogs allows about 60 requests per minute.
      </div>
      <div style={{
        marginTop: 8,
        width: '100%',
        height: 4,
        backgroundColor: darkMode ? '#333' : '#e9ecef',
        borderRadius: 2,
        overflow: 'hidden'
      }}>
        <div style={{
          width: `${pct}%`,
          height: '100%',
          backgroundColor: '#f0ad4e',
          transition: 'width 0.25s linear'
        }} />
      </div>
    </div>
  );
}

function DiscogsAuthTestPageInner() {
  const [results, setResults] = useState([]);
  const params = useSearchParams();
  const router = useRouter();
  const oauthToken = params.get('oauth_token');
  const oauthVerifier = params.get('oauth_verifier');
  const { colors, darkMode } = useContext(ColorContext);

  // Dark mode color helpers
  const t = {
    bg: darkMode ? '#1e1e2e' : '#ffffff',
    bgAlt: darkMode ? '#252538' : '#f8f9fa',
    text: darkMode ? '#ffffff' : '#000000',
    textSecondary: darkMode ? '#ffffff' : '#000000',
    border: darkMode ? '#444' : '#dee2e6',
    inputBg: darkMode ? '#2a2a3d' : '#ffffff',
    errorBg: darkMode ? '#3a1a1a' : '#fee2e2',
    warnBg: darkMode ? '#3d3520' : '#fff3cd',
    hoverBg: darkMode ? '#2d2d40' : '#f0f0f0',
  };

  // Function to darken a color for better contrast
  const darkenColor = (color, amount = 0.3) => {
    if (!color || color === '#ffffff') return '#333333'; // fallback for white/undefined
    const hex = color.replace('#', '');
    const r = Math.max(0, parseInt(hex.substr(0, 2), 16) - Math.floor(255 * amount));
    const g = Math.max(0, parseInt(hex.substr(2, 2), 16) - Math.floor(255 * amount));
    const b = Math.max(0, parseInt(hex.substr(4, 2), 16) - Math.floor(255 * amount));
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
  };

  // Get the button color from DarkMuted
  const buttonColor = colors?.DarkMuted || '#333333';

  // Helper: 1 year in ms (simulate expiry)
  const DISCOGS_AUTH_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;

  // YouTube auth via YouTubeAuth component
  const getTokensRef = useRef(null);
  const [ytAuthState, setYtAuthState] = useState({ isAuthenticated: false, youtubeAuthStatus: { exists: false }, canAuth: false });

  // YouTube playlist creation state
  const [playlistData, setPlaylistData] = useState({
    title: '',
    description: '',
    privacyStatus: 'private'
  });
  const [playlistLoading, setPlaylistLoading] = useState(false);
  const [playlistCreated, setPlaylistCreated] = useState(null);
  const [youtubeError, setYoutubeError] = useState('');
  const [discogsError, setDiscogsError] = useState('');
  const [playlistProgress, setPlaylistProgress] = useState({ added: 0, total: 0 });
  const [discogsInfo, setDiscogsInfo] = useState(null);
  const [currentSearchId, setCurrentSearchId] = useState(null);
  const [rateLimited, setRateLimited] = useState(false);
  const [retryAfter, setRetryAfter] = useState(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [countdownSeconds, setCountdownSeconds] = useState(0);
  const [retryReason, setRetryReason] = useState('rate-limit'); // 'rate-limit' | 'server-error' | 'network'
  const countdownRef = useRef(null);
  useEffect(() => {
    return () => { if (countdownRef.current) clearInterval(countdownRef.current); };
  }, []);
  // Stop/resume for the "add videos to playlist" job. The loop checks the ref
  // between videos (and during retry countdowns); a stopped job is kept in
  // `pausedPlaylistJob` so Resume can pick up on the same playlist. Videos
  // already added are skipped on resume via the localStorage record.
  const stopPlaylistJobRef = useRef(false);
  const [stoppingPlaylistJob, setStoppingPlaylistJob] = useState(false);
  const [pausedPlaylistJob, setPausedPlaylistJob] = useState(null);
  const [useExistingPlaylist, setUseExistingPlaylist] = useState(false);
  const [existingPlaylistId, setExistingPlaylistId] = useState('');
  // Shared playlist picker (same component as Trawl results)
  const [ytPlaylists, setYtPlaylists] = useState(null);
  const [ytPlaylistsLoading, setYtPlaylistsLoading] = useState(false);
  const [ytPlaylistsError, setYtPlaylistsError] = useState('');
  const [lastUsedPlaylistId, setLastUsedPlaylistId] = useState('');
  const [playlistOrder, setPlaylistOrder] = useState('table');
  // On by default: the server refuses to add a video the playlist already has.
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [pushTally, setPushTally] = useState(EMPTY_TALLY);
  useEffect(() => {
    try { setLastUsedPlaylistId(localStorage.getItem('listogs_last_playlist_id') || ''); } catch {}
  }, []);
  const [filteredTableRows, setFilteredTableRows] = useState([]);
  // Pre-search section/subsection selection: a Set of "Section/Subsection" leaf
  // keys to fetch. `null` means "all selected" (the default) — this way the
  // count is never spuriously 0, so the submit button can't get stuck disabled.
  // An explicit empty Set only happens when the user deselects everything.
  // `sectionCounts` is the count tree the server emits once it has loaded the
  // discography listing.
  const [selectedCategories, setSelectedCategories] = useState(null);
  const [sectionCounts, setSectionCounts] = useState(null);
  const [showFetchFilters, setShowFetchFilters] = useState(true);
  const [imageExtractionStatus, setImageExtractionStatus] = useState(null);
  const [imageDownloadUrl, setImageDownloadUrl] = useState(null);
  const [imageDownloadFileName, setImageDownloadFileName] = useState('');
  const [imageDownloadLoading, setImageDownloadLoading] = useState(false);
  const [imageDownloadError, setImageDownloadError] = useState('');
  const [stopRequestLoading, setStopRequestLoading] = useState(false);
  const [socketReconnectKey, setSocketReconnectKey] = useState(0);
  const [videosViewTab, setVideosViewTab] = useState('table');

  /** Persist tokens in localStorage, along with set time */
  const storeDiscogsTokens = (token, verifier) => {
    try {
      localStorage.setItem('discogs_oauth_token', token);
      localStorage.setItem('discogs_oauth_verifier', verifier);
      localStorage.setItem('discogs_oauth_set_time', Date.now().toString());
    } catch (err) {
      console.error('❌ Failed to save tokens:', err);
    }
  };

  // On mount: if oauth_token and oauth_verifier exist, store and redirect
  useEffect(() => {
    if (oauthToken && oauthVerifier) {
      storeDiscogsTokens(oauthToken, oauthVerifier);
      // Redirect to /listogs without query params
      router.replace('/listogs');
    }
    // Only run on mount or when params change
  }, [oauthToken, oauthVerifier, router]);

  // Discogs Auth Status state
  const [discogsAuthStatus, setDiscogsAuthStatus] = useState({
    exists: false,
    token: null,
    verifier: null,
    setTime: null,
    expiresAt: null
  });

  // Check localStorage for Discogs auth tokens and expiry
  useEffect(() => {
    const token = localStorage.getItem('discogs_oauth_token');
    const verifier = localStorage.getItem('discogs_oauth_verifier');
    const setTimeStr = localStorage.getItem('discogs_oauth_set_time');
    let setTime = setTimeStr ? parseInt(setTimeStr, 10) : null;
    let expiresAt = setTime ? setTime + DISCOGS_AUTH_EXPIRY_MS : null;
    setDiscogsAuthStatus({
      exists: !!(token && verifier),
      token,
      verifier,
      setTime,
      expiresAt
    });
  }, []);

  // Add a function to clear Discogs auth from localStorage
  const clearDiscogsAuth = () => {
    localStorage.removeItem('discogs_oauth_token');
    localStorage.removeItem('discogs_oauth_verifier');
    localStorage.removeItem('discogs_oauth_set_time');
    setDiscogsAuthStatus({
      exists: false,
      token: null,
      verifier: null,
      setTime: null,
      expiresAt: null
    });
  };

  // Persist results and form state in localStorage
  const storeListogsData = (results, discogsInput, extractedId, selectedType) => {
    try {
      localStorage.setItem('listogs_results', JSON.stringify(results));
      localStorage.setItem('listogs_discogs_input', discogsInput || '');
      localStorage.setItem('listogs_extracted_id', extractedId || '');
      localStorage.setItem('listogs_selected_type', selectedType || '');
    } catch (err) {
      console.error('❌ Failed to save listogs data:', err);
    }
  };

  // Load persisted data from localStorage
  const loadListogsData = () => {
    try {
      const savedResults = localStorage.getItem('listogs_results');
      const savedInput = localStorage.getItem('listogs_discogs_input');
      const savedId = localStorage.getItem('listogs_extracted_id');
      const savedType = localStorage.getItem('listogs_selected_type');
      
      if (savedResults) {
        setResults(JSON.parse(savedResults));
      }
      if (savedInput) {
        setDiscogsInput(savedInput);
      }
      // Re-detect from the saved input so the type can't be lost: older
      // versions could overwrite the saved type with '' after a search.
      const detected = savedInput ? detectDiscogsInput(savedInput) : null;
      if (detected) {
        setExtractedId(detected.id);
        setSelectedType(detected.type);
      } else {
        if (savedId) {
          setExtractedId(savedId);
        }
        if (savedType) {
          setSelectedType(savedType);
        }
      }
    } catch (err) {
      console.error('❌ Failed to load listogs data:', err);
    }
  };

  // Clear all listogs data
  const clearListogsData = () => {
    try {
      localStorage.removeItem('listogs_results');
      localStorage.removeItem('listogs_discogs_input');
      localStorage.removeItem('listogs_extracted_id');
      localStorage.removeItem('listogs_selected_type');
      setResults([]);
      setDiscogsInput('');
      setExtractedId('');
      setSelectedType(null);
      setLogLines([]);
      setSessionStatus(null);
    } catch (err) {
      console.error('❌ Failed to clear listogs data:', err);
    }
  };

  const [authUrl, setAuthUrl] = useState('');
  const [authUrlLoading, setAuthUrlLoading] = useState(true); // <-- Add loading state
  const getDiscogsURL = async () => {
    try {
      setAuthUrlLoading(true); // <-- Set loading true before fetch
      const apiBaseURL =
        process.env.NODE_ENV === 'development'
          ? 'http://localhost:3030'
          : `${window.location.origin}/internal-api`;

      var queryUrl = `${apiBaseURL}/listogs/discogs/getURL`;
      console.log('🔗 [Frontend] Fetching Discogs auth URL from:', queryUrl);
      const res = await fetch(queryUrl);
      
      if (!res.ok) {
        const errorData = await res.json();
        console.error('❌ [Frontend] Error response:', {
          status: res.status,
          statusText: res.statusText,
          error: errorData
        });
        setAuthUrl(`Error ${res.status}: ${errorData.error || res.statusText}`);
        return;
      }
      
      const data = await res.json();
      console.log('✅ [Frontend] Successfully received auth URL');
      setAuthUrl(data.url || '');
    } catch (err) {
      console.error('❌ [Frontend] Network error fetching Discogs URL:', err);
      setAuthUrl(`Network Error: ${err.message}`);
    } finally {
      setAuthUrlLoading(false); // <-- Set loading false after fetch
    }
  };

  // Call getDiscogsURL on initial mount
  useEffect(() => {
    getDiscogsURL();
  }, []);

  // Load persisted data on mount
  useEffect(() => {
    loadListogsData();
  }, []);

  // Helper to format expiry date
  function formatDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return d.toLocaleString();
  }

  const [testDiscogsAuthResult, setTestDiscogsAuthResult] = useState(null);

  // Socket.io log state
  const [logLines, setLogLines] = useState([]);
  const [socket, setSocket] = useState(null);
  const [socketId, setSocketId] = useState(null);
  const [sessionStatus, setSessionStatus] = useState(null);

  // Ref for auto-scroll
  const logRef = React.useRef(null);
  const [autoScroll, setAutoScroll] = useState(true);

  // Track last non-zero progress for rate limit display
  const lastProgressRef = React.useRef({
    currentIndex: 0,
    total: 0,
    currentVideoIndex: 0,
    totalVideoPages: 0,
    videos: 0
  });

  // Update lastProgressRef when sessionStatus.progress changes and not waiting for rate limit
  useEffect(() => {
    if (sessionStatus && sessionStatus.progress) {
      const { currentIndex, total, currentVideoIndex, totalVideoPages, videos } = sessionStatus.progress;
      // Only update if not waiting for rate limit and values are > 0
      if (
        sessionStatus.status !== 'Waiting for rate limit' &&
        ((currentIndex > 0 && total > 0) || (currentVideoIndex > 0 && totalVideoPages > 0))
      ) {
        lastProgressRef.current = {
          currentIndex: currentIndex || lastProgressRef.current.currentIndex,
          total: total || lastProgressRef.current.total,
          currentVideoIndex: currentVideoIndex || lastProgressRef.current.currentVideoIndex,
          totalVideoPages: totalVideoPages || lastProgressRef.current.totalVideoPages,
          videos: typeof videos !== 'undefined' ? videos : lastProgressRef.current.videos
        };
      }
      // Always update videos count if present
      if (typeof videos !== 'undefined') {
        lastProgressRef.current.videos = videos;
      }
    }
  }, [sessionStatus]);

  // Auto-scroll progress log to bottom when logLines change, unless user scrolled up
  useEffect(() => {
    if (logRef.current && autoScroll) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [logLines, autoScroll]);

  // Handler to detect user scroll and disable auto-scroll if not at bottom
  const handleLogScroll = () => {
    if (logRef.current) {
      const { scrollTop, scrollHeight, clientHeight } = logRef.current;
      // If user is not at the bottom, disable auto-scroll
      if (scrollTop + clientHeight < scrollHeight - 2) {
        setAutoScroll(false);
      } else {
        setAutoScroll(true);
      }
    }
  };

  useEffect(() => {
    // Connect to socket.io server. Use the page's OWN origin so www vs non-www
    // always matches: hardcoding www.martinbarker.me while the page is served
    // from martinbarker.me caused a cross-origin 301 + CORS failure, so the
    // socket never connected and /discogs/api rejected every submit with
    // "Socket not connected" (400).
    const isDev = process.env.NODE_ENV === 'development';
    const socketUrl = isDev
      ? 'http://localhost:3030'
      : window.location.origin;
    const socketPath = isDev
      ? '/socket.io'
      : '/internal-api/socket.io';


    const sock = io(socketUrl, {
      withCredentials: true,
      path: socketPath
    });
    setSocket(sock);

    sock.on('connect', () => {
      setSocketId(sock.id);
    });

    sock.on('connect_error', (err) => {
      console.error('[Socket.IO] connect_error →', err.message);
    });

    // Listen for session log events (per-session)
    sock.on('sessionLog', (msg) => {
      setLogLines(prev => [...prev, msg]);
    });

    // Listen for session results
    sock.on('sessionResults', (result) => {
      //setResults(result);
    });

    // Section/subsection counts for the whole discography (emitted once the
    // listing is loaded, before/while videos are fetched).
    sock.on('sectionCounts', (counts) => {
      if (Array.isArray(counts)) setSectionCounts(counts);
    });

    // Listen for videos 
    sock.on('sessionVideos', (videos) => {
      // --- Remove duplicate videoIds ---
      let uniqueVideos;
      if (Array.isArray(videos)) {
        const seen = new Set();
        uniqueVideos = videos.filter(v => {
          if (!v.videoId) return true;
          if (seen.has(v.videoId)) return false;
          seen.add(v.videoId);
          return true;
        });
      } else if (typeof videos === 'object' && videos !== null) {
        // If videos is an object of releases, deduplicate within all releases
        const seen = new Set();
        uniqueVideos = {};
        Object.entries(videos).forEach(([releaseKey, releaseVideos]) => {
          if (Array.isArray(releaseVideos)) {
            uniqueVideos[releaseKey] = releaseVideos.filter(v => {
              if (!v.videoId) return true;
              if (seen.has(v.videoId)) return false;
              seen.add(v.videoId);
              return true;
            });
          } else {
            // If not array, just assign
            uniqueVideos[releaseKey] = releaseVideos;
          }
        });
      } else {
        uniqueVideos = videos;
      }
      setResults(prev => {
        let newResults;
        // If prev is empty, just set uniqueVideos
        if (!prev || prev.length === 0) {
          newResults = uniqueVideos;
        } else if (Array.isArray(uniqueVideos)) {
          // Merge and deduplicate with previous results
          const seen = new Set();
          newResults = [...prev, ...uniqueVideos].filter(v => {
            if (!v.videoId) return true;
            if (seen.has(v.videoId)) return false;
            seen.add(v.videoId);
            return true;
          });
        } else if (typeof uniqueVideos === 'object' && uniqueVideos !== null) {
          // Merge releases, deduplicate videoIds across all releases
          const merged = { ...prev, ...uniqueVideos };
          const seen = new Set();
          Object.keys(merged).forEach(releaseKey => {
            if (Array.isArray(merged[releaseKey])) {
              merged[releaseKey] = merged[releaseKey].filter(v => {
                if (!v.videoId) return true;
                if (seen.has(v.videoId)) return false;
                seen.add(v.videoId);
                return true;
              });
            }
          });
          newResults = merged;
        } else {
          newResults = uniqueVideos;
        }
        
        // Save to localStorage - use saved input if available
        // This handler is registered once, so the component's state values here
        // are stale (initial ''/null). Read the current form state from storage.
        const savedInput = localStorage.getItem('listogs_discogs_input');
        const savedId = localStorage.getItem('listogs_extracted_id');
        const savedType = localStorage.getItem('listogs_selected_type');
        storeListogsData(newResults, savedInput || discogsInput, savedId || extractedId, savedType || selectedType);
        
        // Trigger auto-populate after results are updated
        setTimeout(() => {
          if (newResults && (Array.isArray(newResults) ? newResults.length > 0 : Object.keys(newResults).length > 0)) {
            console.log('Socket handler triggering autoPopulatePlaylistData with searchId:', currentSearchId);
            autoPopulatePlaylistData(currentSearchId);
          }
        }, 100);
        
        return newResults;
      });
    });

    // Listen for status updates 
    sock.on('sessionStatus', (status) => {
      if (status && status.rateLimit && typeof status.rateLimit.waitMs === 'number') {
        status = { ...status, rateLimit: { ...status.rateLimit, localRetryAt: Date.now() + status.rateLimit.waitMs } };
      }
      setSessionStatus(status); // <-- Save status to state
      if (status && status.task === 'imageZip') {
        setImageExtractionStatus(status);
        if (status.status === 'Image archive ready' || status.status === 'Image extraction failed' || status.status === 'Stopped by user') {
          setImageDownloadLoading(false);
        }
      }
      if (status && status.status === 'Stopped by user') {
        setStopRequestLoading(false);
      }
    });

    // Add beforeunload listener to ensure socket disconnection
    const handleBeforeUnload = () => {
      if (sock) {
        sock.disconnect();
      }
    };
    
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      sock.disconnect();
    };
  }, [socketReconnectKey]);

  // Query /discogs/api endpoint with Discogs type, discogs id, oauthToken, and socketId
  const discogsApiQuery = async (discogsType, discogsId) => {
    try {
      setLogLines([]); // Clear logs before each request
      setSectionCounts(null); // reset counts for the new search
      const apiBaseURL =
        process.env.NODE_ENV === 'development'
          ? 'http://localhost:3030'
          : `${window.location.origin}/internal-api`;

      if (!discogsType || !discogsId) {
        console.error('❌ [Frontend] discogsApiQuery() - discogsType or discogsId is missing');
        return;
      }
      const oauthToken = discogsAuthStatus.token;
      const oauthVerifier = discogsAuthStatus.verifier;
      if (!oauthToken || !oauthVerifier) {
        console.error('❌ [Frontend] discogsApiQuery() - Missing oauthToken or oauthVerifier');
        setTestDiscogsAuthResult({ error: 'Missing oauthToken or oauthVerifier' });
        return;
      }

      const requestUrl = `${apiBaseURL}/discogs/api`;
      console.log('🔍 [Frontend] Making Discogs API request to:', requestUrl);

      const res = await fetch(requestUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          discogsType,
          discogsId,
          oauthToken,
          oauthVerifier,
          socketId,
          // Selected section/subsection leaf keys. `null` = all → omit so the
          // server fetches everything. Otherwise send a proper non-empty subset.
          ...(() => {
            if (!selectedCategories) return {};
            const keys = allCategoryKeys(taxonomyFor(discogsType));
            const selected = keys.filter(k => selectedCategories.has(k));
            return selected.length > 0 && selected.length < keys.length
              ? { includeCategories: selected }
              : {};
          })(),
        })
      });

      if (!res.ok) {
        const errorData = await res.json();
        console.error('❌ [Frontend] Discogs API error response:', {
          status: res.status,
          statusText: res.statusText,
          error: errorData
        });
        setTestDiscogsAuthResult({ 
          error: `API Error ${res.status}: ${errorData.error || res.statusText}`,
          details: errorData.details
        });
        return;
      }

      const data = await res.json();
      console.log('✅ [Frontend] Discogs API success:', data);
      setTestDiscogsAuthResult(data);
    } catch (err) {
      console.error('❌ [Frontend] Network error in discogsApiQuery:', err);
      setTestDiscogsAuthResult({ error: `Network Error: ${err.message}` });
    }
  };

  // --- Discogs URL Submit Form State ---
  const [discogsInput, setDiscogsInput] = useState('');
  const [extractedId, setExtractedId] = useState('');
  const [selectedType, setSelectedType] = useState(null);
  const [inputError, setInputError] = useState('');
  const [discogsResponse, setDiscogsResponse] = useState('');

  // When the detected type changes, reset to the default "all selected" (null),
  // so switching artists starts fresh rather than carrying over a narrowed set.
  useEffect(() => {
    setSelectedCategories(null);
  }, [selectedType]);

  // Flatten the emitted count tree into a { "Section": n, "Section/Sub": n } map
  // for quick lookup next to each checkbox.
  const categoryCountMap = useMemo(() => {
    const m = {};
    if (Array.isArray(sectionCounts)) {
      sectionCounts.forEach(sec => {
        m[sec.section] = sec.count;
        (sec.subsections || []).forEach(sub => { m[`${sec.section}/${sub.name}`] = sub.count; });
      });
    }
    return m;
  }, [sectionCounts]);

  const isFilterableType = selectedType === 'artist' || selectedType === 'label' || selectedType === 'master';
  const activeTaxonomy = useMemo(
    () => (isFilterableType ? taxonomyFor(selectedType) : []),
    [isFilterableType, selectedType]
  );
  const taxonomyKeys = useMemo(() => allCategoryKeys(activeTaxonomy), [activeTaxonomy]);

  // `null` selection means "all". Materialize it to a full Set for reads and on
  // the first toggle so checkbox state and the submit-gate stay consistent.
  const effectiveCategories = selectedCategories || new Set(taxonomyKeys);
  const selectedCategoryCount = taxonomyKeys.filter(k => effectiveCategories.has(k)).length;
  const allCategoriesSelected = taxonomyKeys.length > 0 && selectedCategoryCount === taxonomyKeys.length;

  const toggleCategory = (key) => setSelectedCategories(prev => {
    const next = new Set(prev || taxonomyKeys);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const toggleSection = (section, subs) => setSelectedCategories(prev => {
    const next = new Set(prev || taxonomyKeys);
    const keys = subs.map(s => `${section}/${s}`);
    const allOn = keys.every(k => next.has(k));
    keys.forEach(k => { if (allOn) next.delete(k); else next.add(k); });
    return next;
  });

  const toggleAllCategories = () => setSelectedCategories(
    allCategoriesSelected ? new Set() : null
  );

  // Discogs input change handler (copied logic)
  const handleInputChange = (value) => {
    setDiscogsInput(value);
    setInputError('');
    setExtractedId('');
    setSelectedType(null);
    
    // Save current form state
    storeListogsData(results, value, '', null);

    const detected = detectDiscogsInput(value);
    if (detected) {
      setExtractedId(detected.id);
      setSelectedType(detected.type);
      storeListogsData(results, value, detected.id, detected.type);
      return;
    }

    // If only numbers, assume it *could* be an ID, but don't set type yet
    if (/^\d+$/.test(value)) {
      setExtractedId(value);
      // Don't set selectedType here, let the user choose via radio buttons
    }
  };

  // Discogs search submit handler (mocked, just sets a response)
  const handleSearchClick = async () => {
    if (!selectedType) {
      setInputError('Please select a type (Artist, Label, or List).');
      return;
    }
    if (!discogsInput.trim() || !extractedId) {
      setInputError(`Please enter a valid Discogs ${selectedType} URL.`);
      return;
    }
    setInputError('');
    setDiscogsError(''); // Clear any previous Discogs errors
    
    console.log('=== FORM SUBMISSION DEBUG ===');
    console.log('Submitting discogsInput:', discogsInput);
    console.log('selectedType:', selectedType);
    console.log('extractedId:', extractedId);
    
    // Clear previous playlist data for new search
    setPlaylistData({
      title: '',
      description: ''
    });
    console.log('Cleared previous playlist data');
    
    // Generate new search ID for this search
    const searchId = Date.now().toString();
    setCurrentSearchId(searchId);
    console.log('Generated new search ID:', searchId);
    
    // Save the discogs URL to localStorage before clearing results
    localStorage.setItem('listogs_discogs_input', discogsInput);
    console.log('Saved to localStorage:', localStorage.getItem('listogs_discogs_input'));
    
    setResults([]); // <-- Clear results on new submit
    
    // Fetch Discogs info first for playlist metadata
    console.log('Fetching Discogs info for:', discogsInput);
    const info = await fetchDiscogsInfo(discogsInput);
    console.log('Fetched Discogs info:', info);
    
    // Clear localStorage for new search but keep the discogs input
    storeListogsData([], discogsInput, extractedId, selectedType);
    discogsApiQuery(selectedType, extractedId);
    console.log('=== END FORM SUBMISSION DEBUG ===');
  };

  const handleInputKeyDown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (discogsInput.trim()) {
        handleSearchClick();
      }
    }
  };

  // --- Display results ---
  const videoCount = flattenVideoData(results).length;

  // --- YouTube Playlist Links ---
  const videoIds = getAllVideoIds(results);
  const playlistLinks = [];
  for (let i = 0; i < videoIds.length; i += 50) {
    const batch = videoIds.slice(i, i + 50);
    const url = `https://www.youtube.com/watch_videos?video_ids=${batch.join(',')}`;
    playlistLinks.push(url);
  }

  // Video IDs limited to the rows currently showing under the table's filters,
  // so the "Video IDs" tab and CSV export track the filter (and stay in sync
  // when switching tabs — the table stays mounted, so its filter persists).
  const filteredVideoIds = useMemo(() => {
    const seen = new Set();
    const ids = [];
    (filteredTableRows || []).forEach(r => {
      if (r && r.videoId && !seen.has(r.videoId)) { seen.add(r.videoId); ids.push(r.videoId); }
    });
    return ids;
  }, [filteredTableRows]);
  const filteredVideoIdsString = filteredVideoIds.join(', ');

  // --- Copy to clipboard handler with visual feedback ---
  const [copyButtonClicked, setCopyButtonClicked] = useState(false);
  const handleCopyIds = () => {
    navigator.clipboard.writeText(filteredVideoIdsString);
    setCopyButtonClicked(true);
    setTimeout(() => setCopyButtonClicked(false), 1000); // Reset after 1 second
  };

  const handleFilteredDataChange = useCallback((rows) => {
    setFilteredTableRows(rows || []);
  }, []);

  useEffect(() => {
    return () => {
      if (imageDownloadUrl) {
        URL.revokeObjectURL(imageDownloadUrl);
      }
    };
  }, [imageDownloadUrl]);

  const parseFilenameFromDisposition = useCallback((disposition) => {
    if (!disposition || typeof disposition !== 'string') {
      return null;
    }
    const utfMatch = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    if (utfMatch && utfMatch[1]) {
      try {
        return decodeURIComponent(utfMatch[1]);
      } catch (err) {
        return utfMatch[1];
      }
    }
    const quotedMatch = disposition.match(/filename="?([^";]+)"?/i);
    if (quotedMatch && quotedMatch[1]) {
      return quotedMatch[1];
    }
    return null;
  }, []);

  const handleExtractListImages = useCallback(async () => {
    const accessToken = discogsAuthStatus?.token || discogsAuthStatus?.accessToken;
    const accessVerifier = discogsAuthStatus?.verifier || discogsAuthStatus?.oauthVerifier;

    if (!socketId) {
      setImageDownloadError('Socket connection not established yet. Please wait and try again.');
      return;
    }

    if (selectedType !== 'list' || !extractedId) {
      setImageDownloadError('Please provide a valid Discogs list URL before extracting images.');
      return;
    }

    if (!discogsAuthStatus?.exists || !accessToken) {
      setImageDownloadError('Discogs authentication required to extract list images. Please authorize Discogs first.');
      return;
    }

    if (imageDownloadUrl) {
      URL.revokeObjectURL(imageDownloadUrl);
      setImageDownloadUrl(null);
    }

    setImageDownloadError('');
    setImageExtractionStatus({
      task: 'imageZip',
      status: 'Starting image extraction…',
      progress: null
    });
    setImageDownloadFileName('');
    setImageDownloadLoading(true);

    try {
      const apiBaseURL = process.env.NODE_ENV === 'development'
        ? 'http://localhost:3030'
        : `${window.location.origin}/internal-api`;

      const response = await fetch(`${apiBaseURL}/listogs/discogs/list-images`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify({ 
          listId: extractedId, 
          socketId,
          oauthToken: accessToken,
          oauthVerifier: accessVerifier
        })
      });

      if (!response.ok) {
        let errorMessage = `Failed to generate image archive (status ${response.status})`;
        try {
          const errorData = await response.json();
          if (errorData && errorData.error) {
            errorMessage = errorData.error;
          }
        } catch (err) {
          // ignore JSON parse errors
        }
        throw new Error(errorMessage);
      }

      const blob = await response.blob();
      const disposition = response.headers.get('Content-Disposition');
      const filename = parseFilenameFromDisposition(disposition) || `discogs-list-${extractedId}-images.zip`;
      const blobUrl = URL.createObjectURL(blob);

      setImageDownloadUrl(blobUrl);
      setImageDownloadFileName(filename);
    } catch (err) {
      console.error('[Listogs] Image extraction failed:', err);
      setImageDownloadError(err.message || 'Failed to extract images for this list.');
    } finally {
      setImageDownloadLoading(false);
      setStopRequestLoading(false);
    }
  }, [
    socketId, 
    selectedType, 
    extractedId, 
    imageDownloadUrl, 
    parseFilenameFromDisposition, 
    discogsAuthStatus?.exists, 
    discogsAuthStatus?.token, 
    discogsAuthStatus?.accessToken,
    discogsAuthStatus?.verifier
  ]);

  const handleStopSearch = useCallback(async () => {
    if (!socketId) return;
    setStopRequestLoading(true);
    try {
      const apiBaseURL = process.env.NODE_ENV === 'development'
        ? 'http://localhost:3030'
        : `${window.location.origin}/internal-api`;

      const response = await fetch(`${apiBaseURL}/listogs/stop`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify({ socketId })
      });

      let result = {};
      try {
        result = await response.json();
      } catch (err) {
        result = {};
      }

      if (!response.ok) {
        throw new Error(result.error || `Failed to stop job (status ${response.status})`);
      }

      if (result.stopped) {
        setSessionStatus(prev => ({ ...(prev || {}), status: 'Stopped by user' }));
        setLogLines(prev => [...prev, '🛑 Job cancelled by user.']);
      } else {
        setLogLines(prev => [...prev, 'ℹ️ No active job to stop.']);
      }
    } catch (err) {
      console.error('❌ [Frontend] Stop request failed:', err);
      setLogLines(prev => [...prev, `❌ Stop failed: ${err.message}`]);
    } finally {
      setStopRequestLoading(false);
      setImageDownloadLoading(false);
      setSocketReconnectKey(prev => prev + 1);
      setSocketId(null);
    }
  }, [socketId, setLogLines, setSessionStatus]);

  const inactiveStatuses = new Set([
    null,
    undefined,
    'Done',
    'Image archive ready',
    'No releases found in list',
    'No images available to download',
    'Image extraction failed',
    'Stopped by user'
  ]);
  const canStopJob = Boolean(socketId && sessionStatus && sessionStatus.status && !inactiveStatuses.has(sessionStatus.status));

  // Check if user can create YouTube playlists
  const canCreatePlaylists = ytAuthState.canAuth;
  const isSubmitDisabled = !extractedId || !selectedType || !discogsAuthStatus.exists
    || (isFilterableType && selectedCategoryCount === 0);

  // Fetch Discogs info for the given URL
  const fetchDiscogsInfo = async (url) => {
    try {
      const apiBaseURL = process.env.NODE_ENV === 'development'
        ? 'http://localhost:3030'
        : `${window.location.origin}/internal-api`;

      console.log('🔍 [Frontend] Fetching Discogs info for URL:', url);
      const response = await fetch(`${apiBaseURL}/discogs/info`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify({ url })
      });

      if (response.ok) {
        const data = await response.json();
        console.log('✅ [Frontend] Discogs info fetched successfully:', data);
        setDiscogsInfo(data);
        setDiscogsError(''); // Clear any previous errors
        return data;
      } else {
        let errorData = null;
        try {
          const raw = await response.text();
          if (raw) {
            errorData = JSON.parse(raw);
          }
        } catch (parseErr) {
          console.warn('⚠️ [Frontend] Failed to parse Discogs error payload as JSON');
        }
        console.error('❌ [Frontend] Failed to fetch Discogs info:', {
          status: response.status,
          statusText: response.statusText,
          error: errorData
        });
        
        // Set user-friendly error message
        if (response.status === 429) {
          setDiscogsError('Site is under heavy load. Please try again later.');
        } else if (response.status >= 500) {
          setDiscogsError('Site is under heavy load. Please try again later.');
        } else {
          setDiscogsError('Failed to fetch Discogs data. Please try again later.');
        }
        
        return null;
      }
    } catch (error) {
      console.error('❌ [Frontend] Network error fetching Discogs info:', error);
      setDiscogsError('Site is under heavy load. Please try again later.');
      return null;
    }
  };

  // Auto-populate playlist data based on search results
  const autoPopulatePlaylistData = (searchId = null) => {
    if (videoIds.length === 0) return;
    
    // Only auto-populate for the current search
    if (searchId && currentSearchId && searchId !== currentSearchId) {
      console.log('Skipping auto-populate for old search:', searchId, 'current:', currentSearchId);
      return;
    }

    console.log('=== AUTO-POPULATE DEBUG ===');
    console.log('searchId:', searchId, 'currentSearchId:', currentSearchId);
    console.log('discogsInfo:', discogsInfo);
    console.log('discogsInput:', discogsInput);
    console.log('results length:', results.length);
    console.log('videoIds length:', videoIds.length);

    // Get the Discogs URL with comprehensive fallback logic
    let discogsUrl = 'N/A';
    let discogsName = 'Unknown';
    let discogsProfile = '';

    // 1. Try discogsInfo first (from API response)
    if (discogsInfo && discogsInfo.url) {
      discogsUrl = discogsInfo.url;
      discogsName = discogsInfo.name || 'Unknown';
      discogsProfile = discogsInfo.profile || '';
      console.log('Using discogsInfo URL:', discogsUrl);
    }
    // 2. Try current discogsInput state
    else if (discogsInput && discogsInput.trim()) {
      discogsUrl = discogsInput.trim();
      console.log('Using discogsInput URL:', discogsUrl);
    }
    // 3. Try saved input from localStorage
    else {
      const savedInput = localStorage.getItem('listogs_discogs_input');
      if (savedInput && savedInput.trim()) {
        discogsUrl = savedInput.trim();
        console.log('Using saved input URL:', discogsUrl);
      }
    }

    // Extract name and type from URL if we have a URL but no name
    let discogsType = 'artist'; // default
    if (discogsUrl !== 'N/A') {
      const labelMatch = discogsUrl.match(/discogs\.com\/label\/(\d+)-(.+)/);
      const artistMatch = discogsUrl.match(/discogs\.com\/artist\/(\d+)-(.+)/);
      const masterMatch = discogsUrl.match(/discogs\.com\/master\/(\d+)-(.+)/);
      if (labelMatch) {
        discogsType = 'label';
        if (discogsName === 'Unknown') {
          discogsName = decodeURIComponent(labelMatch[2])
            .replace(/-/g, ' ')
            .replace(/\b\w/g, l => l.toUpperCase());
          console.log('Extracted label name from URL:', discogsName);
        }
      } else if (masterMatch) {
        discogsType = 'master';
        if (discogsName === 'Unknown') {
          discogsName = decodeURIComponent(masterMatch[2])
            .replace(/-/g, ' ')
            .replace(/\b\w/g, l => l.toUpperCase());
          console.log('Extracted master name from URL:', discogsName);
        }
      } else if (artistMatch && discogsName === 'Unknown') {
        discogsName = decodeURIComponent(artistMatch[2])
          .replace(/-/g, ' ')
          .replace(/\b\w/g, l => l.toUpperCase());
        console.log('Extracted artist name from URL:', discogsName);
      }
    }

    // Final fallback: use most common artist from video data
    if (discogsName === 'Unknown') {
      const artistCounts = {};
      const videos = flattenVideoData(results);
      
      videos.forEach(video => {
        if (video.artist) {
          artistCounts[video.artist] = (artistCounts[video.artist] || 0) + 1;
        }
      });

      const mostCommonArtist = Object.keys(artistCounts).reduce((a, b) => 
        artistCounts[a] > artistCounts[b] ? a : b, Object.keys(artistCounts)[0]
      );
      
      if (mostCommonArtist) {
        discogsName = mostCommonArtist;
        console.log('Using most common artist:', discogsName);
      }
    }

    // Create title — include type context for labels and masters
    const typeLabel = discogsType === 'label' ? ' (Label)' : discogsType === 'master' ? ' (Master)' : '';
    const title = `${discogsName}${typeLabel} - All Discogs Videos [Listogs]`;

    // Create description with proper URL
    const sourceLabel = discogsType === 'label' ? 'Discogs Label'
      : discogsType === 'master' ? 'Discogs Master Release'
      : 'Discogs Artist';
    let description = `Curated playlist from Listogs search results.

🔗 Generated by: https://www.martinbarker.me/listogs
📀 Original ${sourceLabel}: ${discogsUrl}`;

    // Add profile info if available
    if (discogsProfile && discogsProfile.trim()) {
      description += `\n\n📝 About: ${discogsProfile.substring(0, 200)}${discogsProfile.length > 200 ? '...' : ''}`;
    }

    description += `\n\nThis playlist was automatically generated from Discogs data using Listogs.`;

    console.log('Final playlist data:', { title, description, discogsUrl });
    console.log('=== END AUTO-POPULATE DEBUG ===');

    setPlaylistData(prev => ({
      ...prev,
      title: title,
      description: description
    }));
  };

  // Auto-populate playlist data when videos are found
  useEffect(() => {
    if (videoIds.length > 0 && canCreatePlaylists) {
      // Always auto-populate when we have videos, even if playlist data exists
      // This ensures fresh playlist data for each new search
      autoPopulatePlaylistData(currentSearchId);
    }
  }, [videoIds.length, canCreatePlaylists, discogsInput, results, discogsInfo, currentSearchId]);

  // Reset rate limiting state
  const resetRateLimitState = () => {
    setRateLimited(false);
    setRetryAfter(null);
    setRetryAttempt(0);
    setYoutubeError('');
  };

  const ytApiBase = () => (process.env.NODE_ENV === 'development'
    ? 'http://localhost:3030'
    : `${window.location.origin}/internal-api`);

  // POST to a read-only playlist endpoint with the signed-in user's tokens.
  const postWithTokens = async (path, body = {}) => {
    const tokens = await getTokensRef.current?.getTokens();
    if (!tokens) throw new Error('Not authenticated with YouTube. Please sign in first.');
    const res = await fetch(`${ytApiBase()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ ...body, tokens }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
    return data;
  };

  const loadYtPlaylists = useCallback(async () => {
    setYtPlaylistsLoading(true);
    setYtPlaylistsError('');
    try {
      const data = await postWithTokens('/youtube/listPlaylists');
      setYtPlaylists(data.playlists || []);
    } catch (err) {
      setYtPlaylistsError(err.message);
      setYtPlaylists([]);
    } finally {
      setYtPlaylistsLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lookupYtPlaylist = useCallback(async (id) => {
    const data = await postWithTokens('/youtube/getPlaylist', { playlistId: id });
    setYtPlaylists(prev => [data.playlist, ...(prev || []).filter(p => p.id !== data.playlist.id)]);
    return { verified: true, playlist: data.playlist };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fetch the channel's playlists the first time "existing playlist" is chosen.
  useEffect(() => {
    if (useExistingPlaylist && canCreatePlaylists && ytPlaylists === null && !ytPlaylistsLoading) loadYtPlaylists();
  }, [useExistingPlaylist, canCreatePlaylists, ytPlaylists, ytPlaylistsLoading, loadYtPlaylists]);

  // A different YouTube account may have signed in: drop the cached list.
  useEffect(() => {
    if (!canCreatePlaylists) setYtPlaylists(null);
  }, [canCreatePlaylists]);

  // Theme for the shared picker, mapped from this page's colours.
  const pickerTheme = {
    text: t.text, sub: darkMode ? '#a0aec0' : '#5a6478', border: t.border,
    input: t.inputBg, card: t.bgAlt,
    ok: darkMode ? '#68d391' : '#16794c', warn: darkMode ? '#f6ad55' : '#b45309',
    bad: darkMode ? '#fc8181' : '#c53030', accent: '#2563eb',
  };

  // The playlist the Add controls and running tally are about right now.
  const activePlaylistId = useExistingPlaylist ? existingPlaylistId.trim() : (playlistCreated?.id || '');
  const activePlaylistRef = useRef(activePlaylistId);
  activePlaylistRef.current = activePlaylistId;

  // Load this playlist's tally. Videos added before the tally existed are only
  // in the older ID list, so bring those across.
  useEffect(() => {
    if (!activePlaylistId) { setPushTally(EMPTY_TALLY); return; }
    const key = listogsTallyKey(activePlaylistId);
    const saved = readTally(key);
    const missing = {};
    for (const id of getPlaylistAddedIds(activePlaylistId)) {
      if (!saved.statuses[id]) missing[id] = { status: 'inserted' };
    }
    setPushTally(Object.keys(missing).length ? writeTally(key, missing) : saved);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePlaylistId]);

  const recordPushStatus = (playlistId, videoId, status) => {
    const saved = writeTally(listogsTallyKey(playlistId), { [videoId]: status });
    if (activePlaylistRef.current === playlistId) setPushTally(saved);
  };

  // Forget what this browser knows about the playlist. The next run re-checks
  // each video against YouTube, so this can't cause duplicates.
  const resetPushTally = () => {
    if (!activePlaylistId) return;
    clearTally(listogsTallyKey(activePlaylistId));
    try { localStorage.removeItem(`listogs_playlist_videos_${activePlaylistId}`); } catch {}
    setPushTally(EMPTY_TALLY);
  };

  const tallyTracks = useMemo(() => filteredVideoIds.map(id => ({ media_id: id })), [filteredVideoIds]);
  const pendingVideoCount = useMemo(() => {
    if (!skipDuplicates || !activePlaylistId) return filteredVideoIds.length;
    return filteredVideoIds.filter(id => {
      const status = pushTally.statuses[id]?.status;
      return status !== 'inserted' && status !== 'skipped';
    }).length;
  }, [filteredVideoIds, pushTally, skipDuplicates, activePlaylistId]);

  // Create YouTube playlist with video IDs
  const createYouTubePlaylist = async () => {
    if (!useExistingPlaylist && !playlistData.title.trim()) {
      setYoutubeError('Please enter a playlist title');
      return;
    }

    if (useExistingPlaylist && !existingPlaylistId.trim()) {
      setYoutubeError('Please choose a playlist (or paste its link or ID)');
      return;
    }

    if (filteredVideoIds.length === 0) {
      setYoutubeError('No videos to add — adjust the Videos table filters.');
      return;
    }

    // Reset rate limiting state when starting new playlist creation
    resetRateLimitState();
    stopPlaylistJobRef.current = false;
    setPausedPlaylistJob(null);
    setPlaylistLoading(true);
    setPlaylistProgress({ added: 0, total: filteredVideoIds.length });

    try {
      const apiBaseURL = process.env.NODE_ENV === 'development'
        ? 'http://localhost:3030'
        : `${window.location.origin}/internal-api`;

      // Get tokens via YouTubeAuth component
      const tokens = await getTokensRef.current?.getTokens();
      if (!tokens) {
        setYoutubeError('Not authenticated with YouTube. Please sign in first.');
        setPlaylistLoading(false);
        return;
      }

      let playlistId;
      let playlistResult;

      if (useExistingPlaylist) {
        // Use existing playlist - extract ID from URL if a full URL was provided
        let rawId = existingPlaylistId.trim();
        try {
          const url = new URL(rawId);
          const listParam = url.searchParams.get('list');
          if (listParam) rawId = listParam;
        } catch {}
        playlistId = rawId;
        playlistResult = { id: playlistId, title: 'Existing Playlist' };
        setLastUsedPlaylistId(playlistId);
        try { localStorage.setItem('listogs_last_playlist_id', playlistId); } catch {}
        if (process.env.NODE_ENV === 'development') {
          console.log('Using existing playlist ID:', playlistId);
        }
      } else {
        // Create new playlist
        const response = await fetch(`${apiBaseURL}/youtube/createPlaylist`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          credentials: 'include',
          body: JSON.stringify({ ...playlistData, tokens })
        });

        if (response.ok) {
          playlistResult = await response.json();
          playlistId = playlistResult.id;
          setPlaylistCreated(playlistResult);
        } else {
          let errorData;
          try {
            errorData = await response.json();
          } catch {
            errorData = {};
          }
          const detail = errorData.reason ? ` (${errorData.reason})` : '';
          setYoutubeError(errorData.error || `Failed to create playlist (HTTP ${response.status})${detail}`);
          setPlaylistLoading(false);
          return;
        }
      }
      
      // Now add videos to the playlist with progress tracking. Use the filtered
      // set so the playlist matches exactly what the Videos table shows.
      if (process.env.NODE_ENV === 'development') {
        console.log(`Adding ${filteredVideoIds.length} videos to playlist...`);
      }
      const orderedVideoIds = playlistOrder === 'reversed' ? [...filteredVideoIds].reverse() : filteredVideoIds;
      const outcome = await addVideosToPlaylist(playlistId, orderedVideoIds, tokens, { allowDuplicates: !skipDuplicates });
      if (outcome === 'stopped') return;

      setPlaylistData({
        title: '',
        description: '',
        privacyStatus: 'private'
      });
    } catch (err) {
      console.error('Error creating playlist:', err);
      setYoutubeError(err.message || 'Failed to create playlist');
    } finally {
      setPlaylistLoading(false);
      setStoppingPlaylistJob(false);
      setPlaylistProgress({ added: 0, total: 0 });
    }
  };

  // Ask the running job to stop. It finishes the video it's on, then halts.
  const stopPlaylistJob = () => {
    stopPlaylistJobRef.current = true;
    setStoppingPlaylistJob(true);
  };

  // Continue a stopped job on the same playlist with the same video list.
  const resumePlaylistJob = async () => {
    const job = pausedPlaylistJob;
    if (!job) return;
    resetRateLimitState();
    stopPlaylistJobRef.current = false;
    setPausedPlaylistJob(null);
    setPlaylistLoading(true);
    setPlaylistProgress({ added: job.added, total: job.total });
    try {
      const tokens = await getTokensRef.current?.getTokens();
      if (!tokens) {
        setPausedPlaylistJob(job);
        setYoutubeError('Not authenticated with YouTube. Please sign in first.');
        return;
      }
      await addVideosToPlaylist(job.playlistId, job.videoIds, tokens, {
        allowDuplicates: job.allowDuplicates, startIndex: job.startIndex, addedSoFar: job.added,
      });
    } catch (err) {
      console.error('Error resuming playlist job:', err);
      setYoutubeError(err.message || 'Failed to resume');
    } finally {
      setPlaylistLoading(false);
      setStoppingPlaylistJob(false);
      setPlaylistProgress({ added: 0, total: 0 });
    }
  };

  // Helper: get set of video IDs already confirmed in a playlist from localStorage
  const getPlaylistAddedIds = (playlistId) => {
    try {
      const raw = localStorage.getItem(`listogs_playlist_videos_${playlistId}`);
      return raw ? new Set(JSON.parse(raw)) : new Set();
    } catch {
      return new Set();
    }
  };

  // Helper: mark a video ID as added to a playlist in localStorage
  const markVideoAdded = (playlistId, videoId, addedSet) => {
    addedSet.add(videoId);
    try {
      localStorage.setItem(`listogs_playlist_videos_${playlistId}`, JSON.stringify([...addedSet]));
    } catch {}
  };

  // Start a visible countdown timer, returns a promise that resolves when done
  const startCountdown = (seconds) => {
    return new Promise((resolve) => {
      setCountdownSeconds(seconds);
      if (countdownRef.current) clearInterval(countdownRef.current);
      let timeoutId;
      countdownRef.current = setInterval(() => {
        if (stopPlaylistJobRef.current) {
          clearInterval(countdownRef.current);
          countdownRef.current = null;
          clearTimeout(timeoutId);
          setCountdownSeconds(0);
          resolve();
          return;
        }
        setCountdownSeconds(prev => {
          if (prev <= 1) {
            clearInterval(countdownRef.current);
            countdownRef.current = null;
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
      timeoutId = setTimeout(() => {
        if (countdownRef.current) {
          clearInterval(countdownRef.current);
          countdownRef.current = null;
        }
        setCountdownSeconds(0);
        resolve();
      }, seconds * 1000);
    });
  };

  // Add videos to playlist with duplicate check via localStorage and auto-retry.
  //
  // This job never gives up on its own. Rate limits / quota, 5xx and network
  // failures are retried on the same video forever with exponential backoff
  // (capped), so a long list survives a quota reset or a flaky connection.
  // The only ways a video is passed over are: it's already in the playlist
  // (409 from the server's check / localStorage), or YouTube says it can never
  // be added (`skip`). With allowDuplicates the already-in-playlist checks are off.
  // The job ends when every video is handled or the user presses Stop.
  const addVideosToPlaylist = async (playlistId, videoIds, initialTokens, { allowDuplicates = false, startIndex = 0, addedSoFar = 0 } = {}) => {
    let tokens = initialTokens;
    try {
      const apiBaseURL = process.env.NODE_ENV === 'development'
        ? 'http://localhost:3030'
        : `${window.location.origin}/internal-api`;

      // Load already-added video IDs for this playlist from localStorage
      const confirmedAdded = getPlaylistAddedIds(playlistId);

      // Deduplicate input
      const seen = new Set();
      const uniqueVideoIds = videoIds.filter(id => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });

      // Count how many we can skip upfront
      const knownInPlaylist = allowDuplicates ? new Set() : confirmedAdded;
      const skippedCount = uniqueVideoIds.filter(id => knownInPlaylist.has(id)).length;
      let addedCount = allowDuplicates ? addedSoFar : skippedCount;
      let skippedUnavailable = 0;

      // Backoff caps (seconds). Rate limits wait longer since quota needs time to recover.
      const RATE_LIMIT_BASE = 10, RATE_LIMIT_CAP = 300;
      const TRANSIENT_BASE = 2, TRANSIENT_CAP = 300;
      const backoff = (base, cap, attempt) => Math.min(base * Math.pow(2, Math.min(attempt - 1, 20)), cap);

      // Reasons that mean the video can never be added - skip immediately, don't retry
      const NON_RETRYABLE_REASONS = [
        'videonotfound', 'videoidrequired', 'invalidvideoid', 'videonoteditable',
        'playlistitemsnotaccessible', 'failedprecondition', 'manualsortrequired',
        'notfound', 'forbidden'
      ];
      const isNonRetryableVideoError = (status, errorData) => {
        if (status === 404 || status === 400) return true;
        const reason = (errorData?.reason || '').toString().toLowerCase();
        const message = (errorData?.error || '').toString().toLowerCase();
        return NON_RETRYABLE_REASONS.some(r => reason.includes(r) || message.includes(r));
      };

      const clearRetryUi = () => {
        setRateLimited(false);
        setRetryAfter(null);
        setRetryAttempt(0);
      };

      // Show the retry banner and wait out the backoff (Stop cuts it short).
      const waitAndRetry = async (reason, attempt, delaySec, message) => {
        setRetryReason(reason);
        setRateLimited(true);
        setRetryAfter(delaySec);
        setRetryAttempt(attempt);
        setYoutubeError(message);
        await startCountdown(delaySec);
        setYoutubeError(`Retrying now... (${addedCount}/${uniqueVideoIds.length} added so far)`);
      };

      setPlaylistProgress({ added: addedCount, total: uniqueVideoIds.length });
      if (skippedCount > 0) {
        setYoutubeError(`Skipping ${skippedCount} videos already in playlist...`);
        await new Promise(r => setTimeout(r, 500));
        setYoutubeError('');
      }

      for (let i = startIndex; i < uniqueVideoIds.length; i++) {
        const videoId = uniqueVideoIds[i];

        // Skip videos we already know are in the playlist
        if (knownInPlaylist.has(videoId)) continue;

        let done = false;
        let attempt = 0;

        while (!done) {
          if (stopPlaylistJobRef.current) {
            clearRetryUi();
            setPausedPlaylistJob({ playlistId, videoIds: uniqueVideoIds, added: addedCount, total: uniqueVideoIds.length, startIndex: i, allowDuplicates });
            setYoutubeError('');
            return 'stopped';
          }

          const position = `video ${addedCount + 1}/${uniqueVideoIds.length}`;
          let response;
          try {
            response = await fetch(`${apiBaseURL}/youtube/addVideoToPlaylist`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'include',
              body: JSON.stringify({ playlistId, videoId, tokens, allowDuplicates })
            });
          } catch (err) {
            // fetch rejected: offline, DNS, server restarting... keep trying.
            console.error(`Network error adding video ${videoId}:`, err);
            attempt++;
            const delaySec = backoff(TRANSIENT_BASE, TRANSIENT_CAP, attempt);
            await waitAndRetry('network', attempt, delaySec,
              `Network error on ${position}. Retrying automatically (attempt ${attempt})...`);
            continue;
          }

          // Added, or already in the playlist (409)
          if (response.ok || response.status === 409) {
            markVideoAdded(playlistId, videoId, confirmedAdded);
            recordPushStatus(playlistId, videoId, { status: response.ok ? 'inserted' : 'skipped' });
            addedCount++;
            setPlaylistProgress({ added: addedCount, total: uniqueVideoIds.length });
            if (attempt > 0) {
              clearRetryUi();
              setYoutubeError('');
            }
            done = true;
            continue;
          }

          const errorData = await response.json().catch(() => ({}));

          // The video can never be added (unavailable, deleted, private, bad id) -
          // skip it immediately instead of retrying it.
          if (errorData.skip || isNonRetryableVideoError(response.status, errorData)) {
            console.warn(`Skipping video ${videoId} - cannot be added (${errorData.reason || errorData.error || response.status})`);
            clearRetryUi();
            recordPushStatus(playlistId, videoId, { status: 'failed', error: errorData.error || `HTTP ${response.status}`, reason: errorData.reason || null });
            skippedUnavailable++;
            done = true;
            continue;
          }

          attempt++;

          // Sign-in expired mid-job: pick up fresh tokens, then retry.
          if (response.status === 401) {
            const fresh = await getTokensRef.current?.getTokens().catch(() => null);
            if (fresh) tokens = fresh;
            const delaySec = backoff(TRANSIENT_BASE, TRANSIENT_CAP, attempt);
            await waitAndRetry('auth', attempt, delaySec,
              fresh
                ? `YouTube sign-in refreshed on ${position}. Retrying (attempt ${attempt})...`
                : `YouTube sign-in expired on ${position}. Sign in again at the top of the page — will keep retrying (attempt ${attempt})...`);
            continue;
          }

          // Rate limited / quota exceeded - wait it out, however long it takes.
          if (response.status === 429 || response.status === 403) {
            recordPushStatus(playlistId, videoId, { status: 'failed', error: errorData.error || 'Rate limited', reason: errorData.reason || 'quotaExceeded' });
            const backoffSec = backoff(RATE_LIMIT_BASE, RATE_LIMIT_CAP, attempt);
            const delaySec = errorData.retryAfter ? Math.max(errorData.retryAfter, backoffSec) : backoffSec;
            await waitAndRetry('rate-limit', attempt, delaySec,
              `Rate limited on ${position}. Auto-retrying in ${delaySec}s (attempt ${attempt})...`);
            continue;
          }

          // Anything else (5xx etc.) is treated as transient.
          const delaySec = backoff(TRANSIENT_BASE, TRANSIENT_CAP, attempt);
          const detail = errorData.error ? `: ${errorData.error}` : '';
          await waitAndRetry('server-error', attempt, delaySec,
            `Server error (HTTP ${response.status}${detail}) on ${position}. Retrying automatically (attempt ${attempt})...`);
        }
      }

      // All done
      clearRetryUi();
      if (addedCount === uniqueVideoIds.length) {
        setYoutubeError('');
      } else {
        const skipNote = skippedUnavailable > 0
          ? ` (${skippedUnavailable} unavailable video${skippedUnavailable === 1 ? '' : 's'} skipped)`
          : '';
        setYoutubeError(`Finished: ${addedCount}/${uniqueVideoIds.length} videos added.${skipNote}`);
      }

      if (process.env.NODE_ENV === 'development') {
        console.log(`Playlist done: ${addedCount}/${uniqueVideoIds.length} videos (${skippedCount} already in playlist)`);
      }
    } catch (err) {
      console.error('Error adding videos to playlist:', err);
      setYoutubeError(err.message || 'Failed to add videos to playlist');
    }
  };

  // --- ExportCSVButton component ---
  const ExportCSVButton = ({ data, fileName, headers }) => {
    const handleExport = () => {
      const generateCsvContent = (data, headers) => {
        const headerRow = headers.join(",");
        const dataRows = data
          .map((row) =>
            headers
              .map((header) => {
                let value = row[header];
                if (Array.isArray(value)) {
                  value = value.join('; ');
                }
                if (typeof value === 'number') {
                  value = value.toString();
                }
                if (typeof value === 'boolean') {
                  value = value ? 'true' : 'false';
                }
                if (typeof value === "string" && (value.includes(",") || value.includes('"'))) {
                  value = `"${value.replace(/"/g, '""')}"`;
                }
                return value ?? "";
              })
              .join(",")
          )
          .join("\n");
        return `${headerRow}\n${dataRows}`;
      };

      const csvContent = generateCsvContent(data, headers);
      const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);

      const link = document.createElement("a");
      link.setAttribute("href", url);
      link.setAttribute("download", fileName || "videos.csv");
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    };

    return (
      <button
        onClick={handleExport}
        style={{
          padding: '8px 16px',
          fontSize: 16,
          background: (!data || data.length === 0) ? '#cccccc' : buttonColor,
          color: 'white',
          border: 'none',
          borderRadius: 6,
          cursor: (!data || data.length === 0) ? 'not-allowed' : 'pointer',
          marginTop: 8,
          transition: 'background-color 0.3s ease'
        }}
        onMouseOver={e => {
          if (data && data.length > 0) {
            e.currentTarget.style.background = darkenColor(buttonColor, 0.2);
          }
        }}
        onMouseOut={e => {
          if (data && data.length > 0) {
            e.currentTarget.style.background = buttonColor;
          }
        }}
        disabled={!data || data.length === 0}
      >
        Export Table to CSV
      </button>
    );
  };

  return (
    <div >
      {/* --- Listogs Info Section --- */}
      <div style={{
        background: t.bg,
        color: t.text,
        border: '1px solid #e3e8ee',
        borderRadius: 8,
        padding: '28px 24px',
        marginBottom: 32,
        boxShadow: '0 2px 8px rgba(0,0,0,0.03)'
      }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', margin: '0 0 8px 0' }}>
          <h1 style={{
            fontSize: 42,
            fontWeight: 700,
            margin: 0,
            color: t.text,
            letterSpacing: '-0.02em',
            lineHeight: 1.1
          }}>
            Listogs
          </h1>
          <span style={{ fontSize: 14, fontWeight: 600, color: t.textSecondary, fontVariantNumeric: 'tabular-nums' }}>
            v{LISTOGS_VERSION}
          </span>
        </div>

        <p style={{ fontSize: 15, margin: '0 0 16px 0', color: t.textSecondary, lineHeight: 1.5 }}>
          Turn a <a href="https://www.discogs.com/" target="_blank" rel="noopener noreferrer" style={{ color: '#0066cc' }}>Discogs</a> artist, label, master, or list URL into a YouTube playlist, CSV export, or image bundle.
        </p>

      </div>
      {/* Discogs Auth Status and Button (combined in one line) */}
      <div style={{
        marginBottom: 24,
        display: 'flex',
        alignItems: 'center',
        gap: 16,
        padding: '16px 20px',
        background: t.bg,
        color: t.text,
        borderRadius: 8,
        border: '1px solid #e3e8ee',
        flexWrap: 'wrap'
      }}>
        {discogsAuthStatus.exists ? (
          <button
            style={{
              color: 'white',
              background: '#dc3545',
              fontWeight: 'bold',
              padding: '10px 24px',
              border: 'none',
              borderRadius: 6,
              fontSize: 16,
              cursor: 'pointer',
              transition: 'background 0.2s'
            }}
            onMouseOver={e => {
              e.currentTarget.style.background = '#c82333';
            }}
            onMouseOut={e => {
              e.currentTarget.style.background = '#dc3545';
            }}
            onClick={clearDiscogsAuth}
          >
            Clear Discogs Auth
          </button>
        ) : (
          <button
            style={{
              color: 'white',
              background: authUrlLoading ? '#cccccc' : buttonColor,
              fontWeight: 'bold',
              padding: '10px 24px',
              border: 'none',
              borderRadius: 6,
              fontSize: 18,
              cursor: authUrlLoading ? 'not-allowed' : 'pointer',
              transition: 'background 0.2s, box-shadow 0.2s',
              boxShadow: '0 2px 8px rgba(0,0,0,0.07)'
            }}
            onClick={() => { if (!authUrlLoading && authUrl) window.location.href = authUrl; }}
            onMouseOver={e => {
              if (!authUrlLoading) {
                e.currentTarget.style.background = darkenColor(buttonColor, 0.2);
                e.currentTarget.style.boxShadow = '0 4px 16px rgba(0,0,0,0.18)';
              }
            }}
            onMouseOut={e => {
              if (!authUrlLoading) {
                e.currentTarget.style.background = buttonColor;
                e.currentTarget.style.boxShadow = '0 2px 8px rgba(0,0,0,0.07)';
              }
            }}
            disabled={authUrlLoading || !authUrl || authUrl.startsWith('Error')}
          >
            {authUrlLoading
              ? 'Fetching Discogs URL...'
              : 'Authorize Discogs'}
          </button>
        )}
        <strong style={{ color: t.text }}>Discogs Auth Status:</strong>{' '}
        {discogsAuthStatus.exists ? (
          <span style={{ color: t.text }}>
            Signed In
          </span>
        ) : (
          <span style={{ color: t.text }}>Not signed in</span>
        )}
      </div>

      {/* YouTube sign-in: on the front page so it's visible before any search */}
      <div id="youtube-signin" style={{ marginBottom: 24 }}>
        <YouTubeAuth
          compact
          returnUrl="/listogs"
          getTokensRef={getTokensRef}
          onAuthStateChange={setYtAuthState}
          darkMode={darkMode}
          hint="Sign in to turn Discogs results into YouTube playlists."
          invalidAuthMessage="If you are not signed in you cannot create YouTube playlists"
        />
      </div>

      {/* --- Discogs URL Submit Form --- */}
      <div style={{
        padding: 20,
        border: `1px solid ${t.border}`,
        borderRadius: 8,
        background: t.bg,
        color: t.text
      }}>
        <h3 style={{ marginTop: 0, color: t.text }}>Discogs URL Submit Form</h3>
        {/* Removed Artist/Label/List radio selection */}
        {/* <div style={{ marginBottom: 8 }}>
          ...radio buttons...
        </div> */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: '480px' }}>
          <input
            type="text"
            value={discogsInput}
            onChange={e => handleInputChange(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="Enter a Discogs URL (artist, label, master, release, or list)"
            style={{ width: '100%', padding: 8, fontSize: 16 }}
            disabled={!discogsAuthStatus.exists}
          />

          {/* Pre-search section/subsection picker. Only for sources that expand
              into many releases (artist/label/master). Counts fill in after the
              discography listing loads. */}
          {isFilterableType && (
            <div style={{ border: `1px solid ${t.border}`, borderRadius: 6, background: t.bg }}>
              <button
                type="button"
                onClick={() => setShowFetchFilters(v => !v)}
                style={{
                  width: '100%', textAlign: 'left', padding: '8px 12px', fontSize: 14,
                  fontWeight: 600, background: 'transparent', color: t.text, border: 'none',
                  cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                }}
              >
                <span>
                  Sections to fetch
                  <span style={{ color: t.textSecondary, fontWeight: 400 }}>
                    {' '}— {selectedCategoryCount} of {taxonomyKeys.length} selected
                  </span>
                </span>
                <span>{showFetchFilters ? '▲' : '▼'}</span>
              </button>

              {showFetchFilters && (
                <div style={{ padding: '4px 12px 12px', maxHeight: 340, overflowY: 'auto' }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                    <button
                      type="button"
                      onClick={toggleAllCategories}
                      style={{
                        padding: '4px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer',
                        background: 'transparent', color: '#0066cc', border: `1px solid ${t.border}`, borderRadius: 4,
                      }}
                    >
                      {allCategoriesSelected ? 'Deselect all' : 'Select all'}
                    </button>
                    <span style={{ fontSize: 11, color: t.textSecondary }}>
                      {sectionCounts ? 'Counts are from the last fetch.' : 'Counts appear after you fetch.'}
                    </span>
                  </div>

                  {activeTaxonomy.map(({ section, subs }) => {
                    const keys = subs.map(s => `${section}/${s}`);
                    const allOn = keys.every(k => effectiveCategories.has(k));
                    const someOn = keys.some(k => effectiveCategories.has(k));
                    const sectionCount = categoryCountMap[section];
                    return (
                      <div key={section} style={{ marginBottom: 10 }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700, color: t.text, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={allOn}
                            ref={el => { if (el) el.indeterminate = !allOn && someOn; }}
                            onChange={() => toggleSection(section, subs)}
                          />
                          {section}
                          {sectionCount != null && (
                            <span style={{ color: t.textSecondary, fontWeight: 600 }}>({sectionCount})</span>
                          )}
                        </label>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 12px', paddingLeft: 22, marginTop: 2 }}>
                          {subs.map(sub => {
                            const key = `${section}/${sub}`;
                            const count = categoryCountMap[key];
                            return (
                              <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: t.text, padding: '1px 0', cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  checked={effectiveCategories.has(key)}
                                  onChange={() => toggleCategory(key)}
                                />
                                <span style={{ flex: 1 }}>{sub}</span>
                                {count != null && (
                                  <span style={{ color: t.textSecondary }}>{count}</span>
                                )}
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}

                  {selectedCategoryCount === 0 && (
                    <div style={{ fontSize: 12, color: '#dc2626', marginTop: 4 }}>
                      Select at least one section to fetch.
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <button
            onClick={handleSearchClick}
            style={{ 
              padding: '8px 16px', 
              fontSize: 16,
              width: '100%',
              background: isSubmitDisabled ? '#cccccc' : buttonColor,
              color: 'white',
              border: 'none',
              borderRadius: 6,
              cursor: isSubmitDisabled ? 'not-allowed' : 'pointer',
              transition: 'background-color 0.3s ease'
            }}
            onMouseOver={e => {
              if (!isSubmitDisabled) {
                e.currentTarget.style.background = darkenColor(buttonColor, 0.2);
              }
            }}
            onMouseOut={e => {
              if (!isSubmitDisabled) {
                e.currentTarget.style.background = buttonColor;
              }
            }}
            disabled={isSubmitDisabled}
          >
            {discogsInput.trim() ? 'Submit' : 'Enter a URL and click to submit'}
          </button>
        </div>
        {discogsError && (
          <div
            style={{
              marginTop: '8px',
              padding: '8px',
              backgroundColor: t.errorBg,
              border: '1px solid #fca5a5',
              borderRadius: '6px',
              color: '#dc2626',
              fontSize: '14px',
              fontWeight: '500'
            }}
          >
            ⚠️ {discogsError}
          </div>
        )}
        {extractedId && (
          <div style={{ marginTop: 8, fontSize: 14 }}>
            Detected ID: <b>{extractedId}</b> {selectedType ? `(Type: ${selectedType})` : ''}
          </div>
        )}
        {/* Show invalid URL message if input is non-empty and no type detected */}
        {discogsInput && !selectedType && (
          <div style={{ color: 'red', marginTop: 8 }}>
            Not a valid Discogs artist, label, master, release, or list URL.
          </div>
        )}
        {inputError && <div style={{ color: 'red', marginTop: 8 }}>{inputError}</div>}
        {discogsResponse && <pre style={{ color: 'green', marginTop: 8 }}>{discogsResponse}</pre>}
      </div>

      {/* Progress - only show when there are logs */}
      {logLines.length > 0 && (
        <div style={{
          padding: 20,
          border: `1px solid ${t.border}`,
          borderRadius: 8,
          background: t.bg,
          color: t.text,
          marginTop: 24
        }}>
          <div style={{ fontWeight: 600, fontSize: 14, color: t.text, marginBottom: 8 }}>Discogs Fetch Status:</div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
            <div style={{ fontFamily: 'monospace', fontSize: 14, color: t.text, flex: 1, minWidth: 0 }}>
              {logLines[logLines.length - 1]}
            </div>
            <button
              onClick={handleStopSearch}
              disabled={!canStopJob || stopRequestLoading}
              style={{
                padding: '8px 16px',
                background: !canStopJob || stopRequestLoading ? '#d3d3d3' : '#ff9800',
                color: '#fff',
                border: 'none',
                borderRadius: 6,
                cursor: !canStopJob || stopRequestLoading ? 'not-allowed' : 'pointer',
                transition: 'background-color 0.2s ease',
                flexShrink: 0
              }}
            >
              {stopRequestLoading ? 'Stopping…' : 'Stop Current Job'}
            </button>
          </div>
          {/* Discogs fetch progress bar */}
          {(() => {
            const p = sessionStatus?.progress || lastProgressRef.current;
            const current = p?.currentIndex || 0;
            const total = p?.total || 0;
            const videos = p?.videos || 0;
            if (total > 0) {
              const pct = Math.min(100, (current / total) * 100);
              return (
                <div style={{ marginTop: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: t.text, marginBottom: 4 }}>
                    <span>Releases: {current} / {total}</span>
                    <span>{videos} video{videos !== 1 ? 's' : ''} found</span>
                  </div>
                  <div style={{
                    width: '100%',
                    height: 8,
                    backgroundColor: darkMode ? '#333' : '#e9ecef',
                    borderRadius: 4,
                    overflow: 'hidden'
                  }}>
                    <div style={{
                      width: `${pct}%`,
                      height: '100%',
                      backgroundColor: '#007bff',
                      transition: 'width 0.3s ease'
                    }} />
                  </div>
                </div>
              );
            }
            return null;
          })()}
          {sessionStatus?.status === 'Waiting for rate limit' && sessionStatus.rateLimit && (
            <DiscogsRateLimitNotice
              key={sessionStatus.rateLimit.localRetryAt}
              rateLimit={sessionStatus.rateLimit}
              t={t}
              darkMode={darkMode}
            />
          )}
        </div>
      )}

      {/* YouTube Playlist Links Section */}
      {playlistLinks.length > 0 && (
        <div style={{ marginTop: 32, marginBottom: 16, background: t.bg, color: t.text, padding: '20px', borderRadius: 8, border: `1px solid ${t.border}` }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
            <h3 style={{ color: t.text, margin: 0 }}>YouTube Playlists (No Account Needed):</h3>
            <button
              onClick={clearListogsData}
              style={{
                color: 'white',
                background: '#dc3545',
                fontWeight: 'bold',
                padding: '8px 16px',
                border: 'none',
                borderRadius: 6,
                fontSize: 14,
                cursor: 'pointer',
                transition: 'background 0.2s'
              }}
              onMouseOver={e => { e.currentTarget.style.background = '#c82333'; }}
              onMouseOut={e => { e.currentTarget.style.background = '#dc3545'; }}
            >
              Clear All Data
            </button>
          </div>
          <ul style={{ paddingLeft: 20, color: t.text, margin: 0 }}>
            {playlistLinks.map((url, idx) => (
              <li key={url}>
                <a href={url} target="_blank" rel="noopener noreferrer" style={{ color: '#0066cc' }}>
                  {`YouTube Playlist ${idx + 1} (${Math.min(50, videoIds.length - idx * 50)} videos)`}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* YouTube Playlist Creation Section */}
      {videoIds.length > 0 && (
        <div style={{ marginTop: 32, marginBottom: 16, background: t.bg, color: t.text, padding: '20px', borderRadius: 8, border: `1px solid ${t.border}` }}>
          <h3 style={{ color: t.text, marginTop: 0 }}>YouTube Playlist (Sign-In Required):</h3>
          {!canCreatePlaylists && (
            <p style={{ marginTop: 0, marginBottom: 16, color: t.textSecondary }}>
              <a href="#youtube-signin" style={{ color: '#0066cc' }}>Sign in with YouTube</a> at the top of the page to create playlists.
            </p>
          )}
          {canCreatePlaylists && (
          <div style={{
            background: t.bg,
            color: t.text,
            border: `1px solid ${t.border}`,
            borderRadius: 6,
            padding: '20px',
          }}>
            <div style={{ marginBottom: 16 }}>
              <label style={{ display: 'flex', alignItems: 'center', marginBottom: 12, fontWeight: 'bold', color: t.text }}>
                <input
                  type="checkbox"
                  checked={useExistingPlaylist}
                  onChange={(e) => setUseExistingPlaylist(e.target.checked)}
                  style={{ marginRight: 8 }}
                />
                Add to existing playlist
              </label>
            </div>

            {useExistingPlaylist ? (
              <div style={{ marginBottom: 16 }}>
                <YouTubePlaylistPicker
                  t={pickerTheme}
                  connected={canCreatePlaylists}
                  playlists={ytPlaylists}
                  loading={ytPlaylistsLoading}
                  error={ytPlaylistsError}
                  selectedId={existingPlaylistId}
                  setSelectedId={setExistingPlaylistId}
                  onReload={loadYtPlaylists}
                  savedId={lastUsedPlaylistId}
                  savedLabel="last used"
                  onLookup={lookupYtPlaylist}
                  notConnectedText="Sign in with YouTube at the top of the page to see your playlists."
                />
              </div>
            ) : (
              <>
                <div style={{ marginBottom: 16 }}>
                  <label style={{ display: 'block', marginBottom: 8, fontWeight: 'bold', color: t.text }}>
                    Playlist Title *
                  </label>
                  <input
                    type="text"
                    value={playlistData.title}
                    onChange={(e) => setPlaylistData(prev => ({ ...prev, title: e.target.value }))}
                    placeholder="Enter playlist title"
                    style={{
                      width: '100%',
                      padding: '10px',
                      border: '1px solid #ced4da',
                      borderRadius: 4,
                      fontSize: 14,
                      color: t.text,
                      background: t.bg
                    }}
                  />
                </div>

                <div style={{ marginBottom: 16 }}>
                  <label style={{ display: 'block', marginBottom: 8, fontWeight: 'bold', color: t.text }}>
                    Description
                  </label>
                  <textarea
                    value={playlistData.description}
                    onChange={(e) => setPlaylistData(prev => ({ ...prev, description: e.target.value }))}
                    placeholder="Enter playlist description (optional)"
                    rows={3}
                    style={{
                      width: '100%',
                      padding: '10px',
                      border: '1px solid #ced4da',
                      borderRadius: 4,
                      fontSize: 14,
                      resize: 'vertical',
                      color: t.text,
                      background: t.bg
                    }}
                  />
                </div>

                <div style={{ marginBottom: 20 }}>
                  <label style={{ display: 'block', marginBottom: 8, fontWeight: 'bold', color: t.text }}>
                    Privacy Status
                  </label>
                  <select
                    value={playlistData.privacyStatus}
                    onChange={(e) => setPlaylistData(prev => ({ ...prev, privacyStatus: e.target.value }))}
                    style={{
                      width: '100%',
                      padding: '10px',
                      border: '1px solid #ced4da',
                      borderRadius: 4,
                      fontSize: 14,
                      background: t.bg,
                      color: t.text
                    }}
                  >
                    <option value="private">Private</option>
                    <option value="public">Public</option>
                    <option value="unlisted">Unlisted</option>
                  </select>
                </div>
              </>
            )}

            <div>
              <SectionTitle t={pickerTheme}>Add the videos</SectionTitle>
              <YouTubeAddVideosControls
                t={pickerTheme}
                order={playlistOrder}
                onOrderChange={setPlaylistOrder}
                orderOptions={ORDER_OPTIONS}
                skipDuplicates={skipDuplicates}
                onSkipDuplicatesChange={setSkipDuplicates}
                skipHintItems="video in the list"
                locked={playlistLoading || !!pausedPlaylistJob}
                canAdd={!playlistLoading && (!!pausedPlaylistJob || (filteredVideoIds.length > 0 && pendingVideoCount > 0))}
                onAdd={pausedPlaylistJob ? resumePlaylistJob : createYouTubePlaylist}
                pushing={playlistLoading}
                onStop={stopPlaylistJob}
                stopping={stoppingPlaylistJob}
                playlist={activePlaylistId ? {
                  id: activePlaylistId,
                  title: useExistingPlaylist
                    ? ytPlaylists?.find(p => p.id === activePlaylistId)?.title
                    : playlistCreated?.snippet?.title,
                } : null}
                buttonLabel={playlistLoading
                  ? `Adding ${playlistProgress.added}/${playlistProgress.total}…`
                  : pausedPlaylistJob
                    ? `Resume — add ${pausedPlaylistJob.total - pausedPlaylistJob.added} remaining`
                    : filteredVideoIds.length === 0
                      ? 'No videos to add'
                      : pendingVideoCount === 0
                        ? 'All videos already added'
                        : `${useExistingPlaylist ? 'Add' : 'Create playlist and add'} ${pendingVideoCount} video${pendingVideoCount === 1 ? '' : 's'}${useExistingPlaylist ? ' to playlist' : ''}`}
              />
              {filteredVideoIds.length !== videoIds.length && (
                <p style={{ fontSize: 12, color: pickerTheme.sub, margin: '10px 0 0' }}>
                  Filtered from {videoIds.length} videos to match the Videos table.
                </p>
              )}

              {activePlaylistId && tallyTracks.length > 0 && (
                <RunningTally
                  t={pickerTheme}
                  tracks={tallyTracks}
                  statusFor={id => pushTally.statuses[id]}
                  updatedAt={pushTally.updatedAt}
                  onReset={playlistLoading ? () => {} : resetPushTally}
                />
              )}

              {/* Stopped job: resume on the same playlist or discard */}
              {!playlistLoading && pausedPlaylistJob && (
                <div style={{
                  marginTop: 12,
                  padding: 12,
                  background: t.bgAlt,
                  border: `1px solid ${t.border}`,
                  borderRadius: 4,
                  color: t.text
                }}>
                  <div style={{ fontSize: 14, marginBottom: 10 }}>
                    ⏸️ Stopped: <strong>{pausedPlaylistJob.added} / {pausedPlaylistJob.total}</strong> videos added to{' '}
                    <a
                      href={`https://www.youtube.com/playlist?list=${pausedPlaylistJob.playlistId}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: buttonColor }}
                    >
                      the playlist
                    </a>.
                  </div>
                  <button
                    onClick={() => setPausedPlaylistJob(null)}
                    style={{
                      padding: '8px 18px',
                      fontSize: 14,
                      background: 'transparent',
                      color: t.text,
                      border: `1px solid ${t.border}`,
                      borderRadius: 6,
                      cursor: 'pointer'
                    }}
                  >
                    Discard
                  </button>
                </div>
              )}
              
              {/* Progress Display */}
              {playlistLoading && playlistProgress.total > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: 14,
                    color: t.text,
                    marginBottom: 6
                  }}>
                    <span>Adding videos: {playlistProgress.added} / {playlistProgress.total}</span>
                    <span>{playlistProgress.total - playlistProgress.added} remaining</span>
                  </div>
                  <div style={{
                    width: '100%',
                    height: 8,
                    backgroundColor: darkMode ? '#333' : '#e9ecef',
                    borderRadius: 4,
                    overflow: 'hidden'
                  }}>
                    <div style={{
                      width: `${(playlistProgress.added / playlistProgress.total) * 100}%`,
                      height: '100%',
                      backgroundColor: '#28a745',
                      transition: 'width 0.3s ease'
                    }} />
                  </div>
                  <div style={{ fontSize: 12, color: t.textSecondary, marginTop: 4, textAlign: 'center' }}>
                    {Math.round((playlistProgress.added / playlistProgress.total) * 100)}% complete
                  </div>
                </div>
              )}
            </div>

            {youtubeError && (
              <div style={{
                marginTop: 16,
                padding: '12px',
                background: rateLimited ? t.warnBg : t.errorBg,
                border: `1px solid ${rateLimited ? (darkMode ? '#665a20' : '#ffeaa7') : (darkMode ? '#5a2020' : '#f5c6cb')}`,
                borderRadius: 4,
                color: t.text
              }}>
                <span style={{ color: t.text }}>
                  {rateLimited
                    ? (retryReason === 'rate-limit' ? '⚠️ Rate Limited: ' : retryReason === 'network' ? '📡 Network Issue: ' : retryReason === 'auth' ? '🔑 Sign-in: ' : '🛠️ Server Error: ')
                    : 'Error: '}{youtubeError}
                </span>
                {rateLimited && countdownSeconds > 0 && (
                  <div style={{ marginTop: 8, fontSize: 14, color: t.text }}>
                    <div style={{ fontWeight: 'bold', fontSize: 22 }}>
                      Retrying in {countdownSeconds} second{countdownSeconds === 1 ? '' : 's'}…
                    </div>
                    <div style={{ marginTop: 4, fontSize: 12, color: t.textSecondary }}>
                      {retryReason === 'rate-limit'
                        ? `Attempt ${retryAttempt} — YouTube API rate limit hit. Will keep retrying automatically.`
                        : retryReason === 'network'
                          ? `Attempt ${retryAttempt} — network connection issue. Will keep retrying until it succeeds.`
                          : retryReason === 'auth'
                            ? `Attempt ${retryAttempt} — YouTube sign-in needs refreshing. Will keep retrying until it succeeds.`
                            : `Attempt ${retryAttempt} — YouTube server returned an error. Will keep retrying until it succeeds.`}
                    </div>
                    <div style={{
                      marginTop: 8,
                      height: 6,
                      background: darkMode ? '#333' : '#e0e0e0',
                      borderRadius: 3,
                      overflow: 'hidden'
                    }}>
                      <div style={{
                        height: '100%',
                        width: `${retryAfter ? ((retryAfter - countdownSeconds) / retryAfter) * 100 : 0}%`,
                        background: '#ffc107',
                        borderRadius: 3,
                        transition: 'width 1s linear'
                      }} />
                    </div>
                  </div>
                )}
                {rateLimited && countdownSeconds === 0 && retryAfter && (
                  <div style={{ marginTop: 8, fontSize: 14, color: t.text }}>
                    <div>Retrying now...</div>
                  </div>
                )}
              </div>
            )}

            {rateLimited && (
              <div style={{
                marginTop: 16,
                padding: '12px',
                background: t.bgAlt,
                border: `1px solid ${t.border}`,
                borderRadius: 4
              }}>
                <div style={{ color: t.text, fontWeight: 'bold', marginBottom: 8 }}>
                  🔄 Auto-Retry Active (Attempt {retryAttempt})
                </div>
                <div style={{ fontSize: 14, color: t.textSecondary }}>
                  Automatically retrying with exponential backoff. You can leave this page open &mdash; it will resume on its own.
                </div>
              </div>
            )}

            {playlistCreated && (
              <div style={{
                marginTop: 16,
                padding: '12px',
                background: t.bg,
                color: t.text,
                border: `1px solid ${t.border}`,
                borderRadius: 4
              }}>
                <div style={{ color: t.text, fontWeight: 'bold', marginBottom: 8 }}>
                  ✅ Playlist Created Successfully!
                </div>
                <div style={{ color: t.text, marginBottom: 4 }}>
                  <strong>Title:</strong> {playlistCreated.snippet?.title}
                </div>
                <div style={{ color: t.text, marginBottom: 4 }}>
                  <strong>ID:</strong> {playlistCreated.id}
                </div>
                <div style={{ color: t.text, marginBottom: 8 }}>
                  <strong>Privacy:</strong> {playlistCreated.status?.privacyStatus}
                </div>
                <a
                  href={`https://www.youtube.com/playlist?list=${playlistCreated.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    color: '#0066cc',
                    textDecoration: 'none',
                    fontWeight: 'bold'
                  }}
                >
                  View Playlist on YouTube →
                </a>
              </div>
            )}
          </div>
          )}
        </div>
      )}

      {/* Videos - tabbed: Table | Video IDs */}
      <div style={{ marginTop: 32, background: t.bg, color: t.text, padding: '20px', borderRadius: 8, border: `1px solid ${t.border}`, boxSizing: 'border-box', maxWidth: '100%', overflowX: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 0, marginBottom: 16, borderBottom: '2px solid #dee2e6' }}>
          <h3 style={{ color: t.text, margin: '0 24px 0 0' }}>Videos</h3>
          <button
            onClick={() => setVideosViewTab('table')}
            style={{
              padding: '8px 16px',
              fontSize: 14,
              fontWeight: 600,
              background: 'none',
              color: videosViewTab === 'table' ? '#0066cc' : t.text,
              border: 'none',
              borderBottom: videosViewTab === 'table' ? '2px solid #0066cc' : '2px solid transparent',
              marginBottom: -2,
              cursor: 'pointer'
            }}
          >
            Table
          </button>
          <button
            onClick={() => setVideosViewTab('ids')}
            disabled={videoIds.length === 0}
            style={{
              padding: '8px 16px',
              fontSize: 14,
              fontWeight: 600,
              background: 'none',
              color: videoIds.length === 0 ? '#adb5bd' : videosViewTab === 'ids' ? '#0066cc' : t.text,
              border: 'none',
              borderBottom: videosViewTab === 'ids' ? '2px solid #0066cc' : '2px solid transparent',
              marginBottom: -2,
              cursor: videoIds.length === 0 ? 'not-allowed' : 'pointer'
            }}
          >
            Video IDs
          </button>
        </div>

        {/* VideoTable stays mounted across tab switches (hidden, not unmounted)
            so its filter selections persist and keep driving filteredTableRows
            for both the CSV export and the Video IDs tab. */}
        <div style={{ display: videosViewTab === 'table' ? 'block' : 'none' }}>
          <VideoTable
            videoData={results}
            onFilteredDataChange={handleFilteredDataChange}
            sourceType={selectedType}
          />
          <div style={{ marginTop: 16 }}>
            <ExportCSVButton
              data={filteredTableRows}
              fileName={extractedId ? `discogs-${extractedId}-videos.csv` : "videos.csv"}
              headers={[
                "releaseTitle",
                "artist",
                "year",
                "releaseType",
                "role",
                "section",
                "subsection",
                "labelsAndCompanies",
                "country",
                "genres",
                "styles",
                "masterId",
                "isMasterRelease",
                "title",
                "videoId",
                "fullUrl",
                "discogsUrl"
              ]}
            />
            <div style={{ fontSize: 14, color: t.text, marginTop: 8 }}>
              Exports the rows exactly as they appear with the active table filters.
            </div>
          </div>
        </div>

        {videosViewTab === 'ids' && videoIds.length > 0 && (
          <div>
            <p style={{ fontSize: 14, color: t.text, marginBottom: 12 }}>
              YouTube Video IDs (comma separated) — <strong>{filteredVideoIds.length}</strong> of {videoIds.length} videos
              {filteredVideoIds.length !== videoIds.length ? ' (filtered to match the table)' : ''}:
            </p>
            {filteredVideoIds.length === 0 ? (
              <p style={{ fontSize: 14, color: t.textSecondary, marginBottom: 12 }}>
                No videos match the current table filters. Switch to the Table tab to adjust which sections are shown.
              </p>
            ) : (
              <>
                <textarea
                  value={filteredVideoIdsString}
                  readOnly
                  rows={Math.min(6, Math.max(2, Math.ceil(filteredVideoIdsString.length / 80)))}
                  style={{
                    width: '100%',
                    fontSize: 14,
                    padding: 8,
                    marginBottom: 8,
                    resize: 'vertical',
                    background: t.bg,
                    color: t.text,
                    border: '1px solid #ccc'
                  }}
                />
                <button
                  onClick={handleCopyIds}
                  style={{
                    padding: '8px 16px',
                    fontSize: 16,
                    background: t.bg,
                    color: t.text,
                    border: '2px solid #333',
                    borderRadius: 6,
                    cursor: 'pointer',
                    fontWeight: 'bold',
                    transition: 'background-color 0.2s ease'
                  }}
                  onMouseOver={e => { e.currentTarget.style.background = t.hoverBg; }}
                  onMouseOut={e => { e.currentTarget.style.background = t.bg; }}
                >
                  {copyButtonClicked ? `Copied ${filteredVideoIds.length} IDs!` : `Copy ${filteredVideoIds.length} IDs to Clipboard`}
                </button>
              </>
            )}
          </div>
        )}

      {selectedType === 'list' && extractedId && (
        <div style={{
          marginTop: 32,
          padding: 20,
          border: `1px solid ${t.border}`,
          borderRadius: 8,
          background: t.bgAlt
        }}>
          <h3 style={{ marginTop: 0 }}>Discogs List Images</h3>
          <p style={{ color: t.text, marginBottom: 12 }}>
            Download the first image from each release in this Discogs list as a single .zip archive.
          </p>
          {imageExtractionStatus && imageExtractionStatus.task === 'imageZip' && (
            <div style={{
              marginBottom: 12,
              padding: 12,
              borderRadius: 6,
              background: '#e9ecef',
              color: t.textSecondary,
              fontSize: 14
            }}>
              <strong>{imageExtractionStatus.status}</strong>
              {imageExtractionStatus.progress && (
                <div style={{ marginTop: 6 }}>
                  {typeof imageExtractionStatus.progress.downloaded !== 'undefined' && (
                    <div>Images downloaded: {imageExtractionStatus.progress.downloaded}</div>
                  )}
                  {typeof imageExtractionStatus.progress.current !== 'undefined' && typeof imageExtractionStatus.progress.total !== 'undefined' && imageExtractionStatus.progress.total > 0 && (
                    <div>
                      Releases processed: {Math.min(imageExtractionStatus.progress.current, imageExtractionStatus.progress.total)} / {imageExtractionStatus.progress.total}
                    </div>
                  )}
                  {imageExtractionStatus.currentRelease && (
                    <div style={{ marginTop: 4 }}>Current release: {imageExtractionStatus.currentRelease}</div>
                  )}
                </div>
              )}
              {imageExtractionStatus.error && (
                <div style={{ marginTop: 6, color: '#dc3545' }}>Error: {imageExtractionStatus.error}</div>
              )}
            </div>
          )}

          {imageDownloadError && (
            <div style={{
              marginBottom: 12,
              padding: 12,
              borderRadius: 6,
              background: t.errorBg,
              border: '1px solid #fca5a5',
              color: '#dc2626',
              fontSize: 14
            }}>
              ⚠️ {imageDownloadError}
            </div>
          )}

          <button
            onClick={handleExtractListImages}
            disabled={imageDownloadLoading || !socketId || !discogsAuthStatus?.exists}
            style={{
              padding: '10px 24px',
              fontSize: 16,
              background: imageDownloadLoading || !socketId || !discogsAuthStatus?.exists ? '#cccccc' : buttonColor,
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              cursor: imageDownloadLoading || !socketId || !discogsAuthStatus?.exists ? 'not-allowed' : 'pointer',
              transition: 'background-color 0.3s ease'
            }}
            onMouseOver={e => {
              if (!imageDownloadLoading && socketId && discogsAuthStatus?.exists) {
                e.currentTarget.style.background = darkenColor(buttonColor, 0.2);
              }
            }}
            onMouseOut={e => {
              if (!imageDownloadLoading && socketId && discogsAuthStatus?.exists) {
                e.currentTarget.style.background = buttonColor;
              }
            }}
          >
            {imageDownloadLoading ? 'Preparing images…' : 'Extract Images (.zip)'}
          </button>
          {!discogsAuthStatus?.exists && (
            <div style={{ marginTop: 8, fontSize: 13, color: '#6c757d' }}>
              Authenticate with Discogs above to enable image extraction.
            </div>
          )}

          {imageDownloadUrl && (
            <div style={{ marginTop: 12 }}>
              <a
                href={imageDownloadUrl}
                download={imageDownloadFileName || `discogs-list-${extractedId}-images.zip`}
                style={{ color: '#007bff', textDecoration: 'underline' }}
              >
                Download {imageDownloadFileName || 'Discogs List Images'}
              </a>
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}

export default function DiscogsAuthTestPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <DiscogsAuthTestPageInner />
    </Suspense>
  );
}