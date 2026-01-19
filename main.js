import dayjs from "dayjs";
import relativeTime from "dayjs-relativeTime";
import { translations } from "./translations.js";

dayjs.extend(relativeTime);

const TWEET_COLLECTION = "tweet_v3"; 
const PROFILE_COLLECTION = "profile_v2"; 
const LIKE_COLLECTION = "like_v1";
const BAN_COLLECTION = "ban_v1";
const BLOG_COLLECTION = "blog_v2";
const BLOG_COMMENT_COLLECTION = "blog_comment_v2";
const DM_COLLECTION = "dm_message_v1";
const FOLLOW_COLLECTION = "follow_v1";
const VERIFIED_COLLECTION = "verified_v1";
const NOTIFICATION_COLLECTION = "notification_v3";
const BOOKMARK_COLLECTION = "bookmark_v1";
const MAX_TWEET_LENGTH = 300;
const DEFAULT_BANNER = "asset_profile_bg.png";
const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB for video support

let room;
let tweetsCollection;
let profilesCollection;
let likesCollection;
let bansCollection;
let blogsCollection;
let blogCommentsCollection;
let followsCollection;
let verifiedCollection;
let notificationsCollection;
let bookmarksCollection;
let tweetsState = [];
let likesState = [];
let bansState = [];
let blogsState = [];
let blogCommentsState = [];
let dmsCollection;
let dmsState = [];
let followsState = [];
let verifiedState = [];
let notificationsState = [];
let bookmarksState = [];
let lastNotifCheck = parseInt(localStorage.getItem('twitter_last_notif_check') || '0');
let profilesState = {}; // username -> profile object
let currentProfile = null;
let quotingId = null; // Track if we are quoting a post
let isAdminMode = false;
let isAdminBulkMode = false;
let tweetsFetchLimit = 1000;
let isFetchingMore = false;
let hasMoreTweets = true;
let adminSelectedTweetIds = new Set();
let recentTweetTimestamps = []; // Local history for rate limiting
let tweetBlockExpiry = parseInt(localStorage.getItem('twitter_block_expiry') || '0');
let lastTweetTime = 0;
let editingBlogId = null;
let isGuestView = false;
let adminSelectedTweetId = null;
let currentUser = null;
let isUnauthenticated = false;
let viewingUser = null; // null for home, or username for specific profile
let viewingHashtag = null; // null or hashtag string (without #)
let viewingTweetId = null; // For specific tweet + replies view
let detailViewForceShowReply = false;
let timelineMode = 'latest'; // 'latest', 'hot', 'verified'
let viewingDMUser = null; // Currently selected user in DM view
let replyingTo = null; // { id, handle }
let searchParams = { query: "", type: "tweets", matchMode: "normal" }; // { query, type: 'tweets' | 'users', matchMode: 'normal' | 'exact' }

// Preferences State
let currentLanguage = localStorage.getItem('twitter_lang') || 'en';
let uiMode = localStorage.getItem('twitter_ui_mode') || 'auto';
let darkMode = localStorage.getItem('twitter_dark_mode') === 'true';

function t(key) {
  return (translations[currentLanguage] && translations[currentLanguage][key]) || translations['en'][key] || key;
}

function applyUIMode() {
  document.body.classList.remove('force-desktop', 'force-mobile');
  if (uiMode !== 'auto') {
    document.body.classList.add('force-' + uiMode);
  }
  document.body.classList.toggle('dark-mode', darkMode);
}

function translateStaticHTML() {
  const confirmHeader = document.querySelector("#confirm-modal .modal-header");
  const confirmYes = document.getElementById("confirm-modal-yes");
  const confirmNo = document.getElementById("confirm-modal-no");
  if (confirmHeader) confirmHeader.textContent = t('confirm');
  if (confirmYes) confirmYes.textContent = t('delete');
  if (confirmNo) confirmNo.textContent = t('cancel');

  const retweetHeader = document.querySelector("#retweet-modal .modal-header");
  const retweetBody = document.querySelector("#retweet-modal .modal-body");
  const retweetNormal = document.getElementById("retweet-modal-normal");
  const retweetQuote = document.getElementById("retweet-modal-quote");
  const retweetCancel = document.getElementById("retweet-modal-cancel");
  if (retweetHeader) retweetHeader.textContent = t('retweet');
  if (retweetBody) retweetBody.textContent = t('retweetChoiceDesc');
  if (retweetNormal) retweetNormal.textContent = t('retweetNormally');
  if (retweetQuote) retweetQuote.textContent = t('quotePost');
  if (retweetCancel) retweetCancel.textContent = t('cancel');
}

async function loadMoreTweets() {
  if (isFetchingMore || !hasMoreTweets) return;
  
  isFetchingMore = true;
  updateView(); // Trigger view to show loading indicator

  const oldLength = tweetsState.length;
  tweetsFetchLimit += 1000;
  
  try {
    const more = await tweetsCollection.getList({ limit: tweetsFetchLimit });
    updateTweetsState(more);
    
    // If the count didn't increase, we likely hit the end of the database
    if (tweetsState.length <= oldLength && more.length < tweetsFetchLimit) {
      hasMoreTweets = false;
    }
  } catch (err) {
    console.error("Load more failed", err);
  } finally {
    isFetchingMore = false;
    updateView();
  }
}

async function init() {
  applyUIMode();
  translateStaticHTML();
  room = new WebsimSocket();
  await room.initialize();

  // initialize records
  tweetsCollection = room.collection(TWEET_COLLECTION);
  profilesCollection = room.collection(PROFILE_COLLECTION);
  likesCollection = room.collection(LIKE_COLLECTION);
  bansCollection = room.collection(BAN_COLLECTION);
  blogsCollection = room.collection(BLOG_COLLECTION);
  blogCommentsCollection = room.collection(BLOG_COMMENT_COLLECTION);
  followsCollection = room.collection(FOLLOW_COLLECTION);
  verifiedCollection = room.collection(VERIFIED_COLLECTION);
  notificationsCollection = room.collection(NOTIFICATION_COLLECTION);
  bookmarksCollection = room.collection(BOOKMARK_COLLECTION);
  const websimUser = await window.websim.getCurrentUser();
  isUnauthenticated = !websimUser;
  currentUser = websimUser || { username: 'guest', id: 'guest' };

  // Listen for admin events
  room.onmessage = (event) => {
    const data = event.data;
    if (data.type === "announcement") {
      showAnnouncement(data.text);
    } else if (data.type === "force_refresh") {
      if (currentUser.username !== 'snowjelly') location.reload();
    } else if (data.type === "user_banned") {
      const myUsername = (currentUser.username || "").toLowerCase();
      const targetUsername = (data.target || "").toLowerCase();
      if (targetUsername === myUsername && myUsername !== 'snowjelly') {
        const banObj = { type: data.banType, reason: data.reason, expires_at: data.expires_at };
        showBanScreen(banObj);
      }
    }
  };

  // Check ban status
  bansCollection.subscribe((list) => {
    bansState = list;
    
    // Case-insensitive ban check (using target_username to avoid collision with record creator field)
    const myUsername = (currentUser.username || "").toLowerCase();
    const myBan = list.find(b => (b.target_username || "").toLowerCase() === myUsername);
    
    // Admin (snowjelly) is immune to the persistent lockout screen for safety
    if (myBan && myUsername !== 'snowjelly') {
      const isExpired = myBan.type === 'temp' && myBan.expires_at && dayjs().isAfter(dayjs(myBan.expires_at));
      if (!isExpired) {
        showBanScreen(myBan);
      } else {
        hideBanScreen();
      }
    } else {
      // If no ban or user is admin, ensure screen is hidden (unless manually previewed)
      if (!window.isPreviewingBan) hideBanScreen();
    }
    updateAdminBanList();
  });

  // Load Blogs
  blogsCollection.subscribe((list) => {
    blogsState = list;
    renderSidebar();
    updateView();
  });

  // Load Blog Comments
  blogCommentsCollection.subscribe((list) => {
    blogCommentsState = list;
    updateView();
  });

  // Load Follows
  followsCollection.subscribe((list) => {
    followsState = list;
    updateView();
  });

  // Load Verified
  verifiedCollection.subscribe((list) => {
    verifiedState = list;
    updateView();
    updateAdminVerifiedList();
  });

  // Load Notifications
  notificationsCollection.subscribe((list) => {
    notificationsState = list;
    updateNotificationBadge();
    updateView();
  });

  // Load Bookmarks
  bookmarksCollection.subscribe((list) => {
    bookmarksState = list;
    updateView();
  });

  // Load DMs
  dmsCollection = room.collection(DM_COLLECTION);
  dmsCollection.subscribe((list) => {
    dmsState = list;
    updateView();
  });

  buildStaticLayout(currentUser);
  attachPreferenceHandlers();
  initAdminPanel();
  startCooldownTimer();
  attachUpdateBoxHandlers(currentUser);
  attachDetailReplyHandlers();
  attachProfileHandlers();
  attachNavigationHandlers();

  // Infinite Scroll Listener for Latest Timeline and Profiles
  const centerCol = document.querySelector('.app-column-center');
  if (centerCol) {
    centerCol.addEventListener('scroll', () => {
      const isNearBottom = centerCol.scrollTop + centerCol.clientHeight >= centerCol.scrollHeight - 800;
      const isLatestTimeline = document.getElementById("view-timeline").classList.contains("active") && timelineMode === 'latest';
      const isUserProfile = document.getElementById("view-user-profile").classList.contains("active");
      
      if (isNearBottom && (isLatestTimeline || isUserProfile)) {
        loadMoreTweets();
      }
    });
  }

  // Load profiles (with a high limit to ensure we see everyone's metadata)
  const allProfiles = await profilesCollection.getList({ limit: 10000 });
  const syncProfiles = (list) => {
    // Merge existing with new to ensure we don't lose anyone
    list.forEach(p => {
      profilesState[p.username] = p;
    });
    
    // Explicitly sync currentProfile with latest state to fix avatar desyncs
    if (currentUser && profilesState[currentUser.username]) {
      currentProfile = profilesState[currentUser.username];
    }
    
    updateView();
    updateHeaderDisplay();
    fillProfileForm();
  };

  syncProfiles(allProfiles);
  profilesCollection.subscribe(syncProfiles);

  // Load Likes
  likesCollection.subscribe((list) => {
    likesState = list;
    updateView();
  });

  // Update sidebar when tweets change (for trending)
  tweetsCollection.subscribe((list) => {
    updateTweetsState(list);
    renderSidebar();
  });

  // Load current user profile
  const myProfiles = await profilesCollection.filter({ username: currentUser.username }).getList();
  if (myProfiles.length > 0) {
    currentProfile = myProfiles[0];
  } else {
    // Default profile
    currentProfile = await profilesCollection.create({
      nickname: currentUser.username,
      bio: "",
      avatarUrl: "",
      bannerUrl: ""
    });
  }
  fillProfileForm();
  updateHeaderDisplay();

  // Initial fetch tweets (using the full fetch limit to show all history)
  const initialTweets = await tweetsCollection.getList({ limit: tweetsFetchLimit });
  updateTweetsState(initialTweets);
  renderSidebar();
}

function updateNotificationBadge() {
  const badge = document.getElementById("notif-badge");
  const mobileBadge = document.getElementById("notif-badge-mobile");
  
  if (isUnauthenticated || isGuestView) {
    if (badge) badge.style.display = "none";
    if (mobileBadge) mobileBadge.style.display = "none";
    return;
  }

  const unreadCount = notificationsState.filter(n => 
    n.target_username === currentUser.username && 
    n.from_username !== currentUser.username
  ).length;

  const displayText = unreadCount > 9 ? "9+" : unreadCount;

  if (badge) {
    badge.style.display = unreadCount > 0 ? "flex" : "none";
    badge.textContent = displayText;
  }
  if (mobileBadge) {
    mobileBadge.style.display = unreadCount > 0 ? "flex" : "none";
    mobileBadge.textContent = displayText;
  }
}

function updateHeaderDisplay() {
  const avatarEl = document.getElementById("topbar-avatar");
  const usernameEl = document.getElementById("topbar-username");
  
  // Update dynamic labels that might have changed with language
  const navFollowing = document.getElementById("nav-following-main");
  if (navFollowing) navFollowing.textContent = t('following');

  const navSupportMain = document.getElementById("nav-support-main");
  if (navSupportMain) navSupportMain.textContent = t('support');

  // Mobile Nav items
  const navSearchMobile = document.getElementById("nav-search-mobile");
  const navBlogMobile = document.getElementById("nav-blog-mobile");
  const navNotifMobile = document.getElementById("nav-notif-mobile");
  
  if (navSearchMobile) navSearchMobile.textContent = t('search');
  if (navBlogMobile) navBlogMobile.textContent = t('blog');
  if (navNotifMobile) {
    // Preserve badge when updating text
    const badge = document.getElementById("notif-badge-mobile");
    navNotifMobile.textContent = t('notifications').substring(0, 5) + '.';
    if (badge) navNotifMobile.appendChild(badge);
  }
  
  const searchInput = document.querySelector(".app-search-input");
  if (searchInput) searchInput.placeholder = t('searchPlaceholder');

  const dropdownHome = document.getElementById("nav-home");
  const dropdownProfile = document.getElementById("nav-profile");
  const dropdownSettings = document.getElementById("nav-edit-profile");
  const dropdownPrefs = document.getElementById("nav-preferences");
  const dropdownGuest = document.getElementById("nav-guest-preview");
  const dropdownAdmin = document.getElementById("nav-admin-toggle");
  const dropdownFollowing = document.getElementById("nav-following-dropdown");
  const dropdownSupport = document.getElementById("nav-support-dropdown");
  const dropdownBookmarks = document.getElementById("nav-bookmarks");
  const dropdownBlogAdmin = document.getElementById("nav-blog-admin");

  if (dropdownHome) dropdownHome.textContent = t('home');
  if (dropdownProfile) dropdownProfile.textContent = t('myProfile');
  if (dropdownSettings) dropdownSettings.textContent = t('settings');
  if (dropdownPrefs) dropdownPrefs.textContent = t('preferences');
  if (dropdownGuest) dropdownGuest.textContent = t('guest');
  if (dropdownAdmin) dropdownAdmin.textContent = t('admin');
  if (dropdownFollowing) dropdownFollowing.textContent = t('following');
  if (dropdownSupport) dropdownSupport.textContent = t('support');
  if (dropdownBookmarks) dropdownBookmarks.textContent = t('bookmarks');
  if (dropdownBlogAdmin) dropdownBlogAdmin.textContent = t('writeBlog');

  const warningBanner = document.getElementById("login-warning-banner");
  
  if (warningBanner) {
    warningBanner.classList.toggle("active", isUnauthenticated || isGuestView);
    warningBanner.textContent = t('loginWarning');
  }
  
  let displayAvatar;
  let displayName;

  if (isGuestView) {
    displayAvatar = "https://images.websim.com/avatar/guest";
    displayName = "Guest";
  } else {
    displayAvatar = (currentProfile && currentProfile.avatarUrl) || 
                         `https://images.websim.com/avatar/${encodeURIComponent(currentUser.username)}`;
    displayName = (currentProfile && currentProfile.nickname) || currentUser.username;
  }

  if (avatarEl) avatarEl.style.backgroundImage = `url('${displayAvatar}')`;
  if (usernameEl) usernameEl.textContent = displayName;
}

function fillProfileForm() {
  if (!currentProfile) return;
  const nickInput = document.getElementById("profile-nickname-input");
  const bioInput = document.getElementById("profile-bio-input");
  const preview = document.getElementById("profile-avatar-preview");
  const bannerPreview = document.getElementById("profile-banner-preview");

  // Only update fields if the user isn't currently editing them
  if (nickInput && document.activeElement !== nickInput) nickInput.value = currentProfile.nickname || "";
  if (bioInput && document.activeElement !== bioInput) bioInput.value = currentProfile.bio || "";
  
  if (preview) {
    const displayAvatar = currentProfile.avatarUrl || 
                         `https://images.websim.com/avatar/${encodeURIComponent(currentUser.username)}`;
    preview.style.backgroundImage = `url('${displayAvatar}')`;
  }
  if (bannerPreview) {
    const displayBanner = currentProfile.bannerUrl || DEFAULT_BANNER;
    bannerPreview.style.backgroundImage = `url('${displayBanner}')`;
  }
}

function updateTweetsState(newList) {
  // Merge logic to handle historical tweets and real-time updates
  const map = new Map(tweetsState.map(t => [t.id, t]));
  
  // Update/Add from newList
  newList.forEach(t => map.set(t.id, t));
  
  // Update local state with the new batch. 
  // We only add/update to ensure old posts stay in memory even if the 
  // subscription window or fetch limit doesn't include them anymore.
  tweetsState = Array.from(map.values());
  updateView();
}

function switchView(viewName) {
  if (viewName !== 'userProfile') viewingUser = null;
  if (viewName !== 'hashtag') viewingHashtag = null;
  if (viewName !== 'blogDetail') window.viewingBlogId = null;
  if (viewName !== 'tweetDetail') {
    viewingTweetId = null;
    detailViewForceShowReply = false;
  }
  if (viewName !== 'preferences') { /* no-op */ }

  if (viewName === 'notifications') {
    lastNotifCheck = Date.now();
    localStorage.setItem('twitter_last_notif_check', lastNotifCheck.toString());
    updateNotificationBadge();
  }

  const viewsList = {
    timeline: document.getElementById("view-timeline"),
    following: document.getElementById("view-following"),
    editProfile: document.getElementById("view-edit-profile"),
    userProfile: document.getElementById("view-user-profile"),
    search: document.getElementById("view-search"),
    hashtag: document.getElementById("view-hashtag"),
    blogAdmin: document.getElementById("view-blog-admin"),
    blogDetail: document.getElementById("view-blog-detail"),
    blogList: document.getElementById("view-blog-list"),
    tweetDetail: document.getElementById("view-tweet-detail"),
    preferences: document.getElementById("view-preferences"),
    notifications: document.getElementById("view-notifications"),
    messages: document.getElementById("view-messages"),
    support: document.getElementById("view-support"),
    bookmarks: document.getElementById("view-bookmarks")
  };

  Object.keys(viewsList).forEach(v => {
    if (viewsList[v]) viewsList[v].classList.toggle("active", v === viewName);
  });

  // Scroll to top on navigation
  window.scrollTo({ top: 0, behavior: 'smooth' });

  const userToggle = document.getElementById("topbar-user-toggle");
  if (userToggle) userToggle.classList.remove("active");

  updateView();
}
window.switchView = switchView;

const FORBIDDEN_WORDS = [
  "fuck", "shit", "asshole", "bitch", "cunt", "dick", "pussy", "faggot", "nigger", 
  "nigga", "kike", "tranny", "retard", "slut", "whore", "bastard"
];

const EXTREME_SLURS = ["nigger", "kike", "faggot", "tranny", "retard"];

function checkCensorship(text) {
  if (!text) return { allowed: true };
  
  // Lookalike map for common bypasses
  const lookalikes = {
    '4': 'a', '@': 'a', '^': 'a', '∂': 'a', 'α': 'a',
    '8': 'b', 'ß': 'b',
    '3': 'e', '€': 'e', 'ε': 'e',
    '1': 'i', '!': 'i', '|': 'i', '¡': 'i', 'l': 'i',
    '0': 'o', 'º': 'o', 'σ': 'o',
    '5': 's', '$': 's', '§': 's',
    '7': 't', '+': 't', '†': 't',
    '9': 'g', 'q': 'g',
    '#': 'h',
    'vv': 'w', 'v': 'u'
  };

  const normalizedText = text.toLowerCase();
  
  // 1. Simple word check
  for (const word of FORBIDDEN_WORDS) {
    const regex = new RegExp(`\\b${word}\\b`, 'i');
    if (regex.test(normalizedText)) return { allowed: false, word };
  }

  // 2. Heavy normalization to catch bypasses (l0ve -> love, f.u.c.k -> fuck)
  let heavyNormalized = "";
  for (let char of normalizedText) {
    heavyNormalized += lookalikes[char] || char;
  }
  
  // Strip all non-alphabetic to catch spacing/punctuation bypasses (n.i.g.g.e.r)
  const squashed = heavyNormalized.replace(/[^a-z]/g, '');

  for (const word of FORBIDDEN_WORDS) {
    // For extreme slurs, we check the squashed version to ensure no bypasses
    if (EXTREME_SLURS.includes(word)) {
      if (squashed.includes(word)) return { allowed: false, word };
    } else {
      // For standard cuss words, check if they are whole words in the heavy normalized version
      const regex = new RegExp(`\\b${word}\\b`, 'i');
      if (regex.test(heavyNormalized)) return { allowed: false, word };
    }
  }

  return { allowed: true };
}

function startCooldownTimer() {
  const timerDisplay = document.getElementById("update-cooldown-timer");
  const submitBtn = document.getElementById("update-submit");

  setInterval(() => {
    const now = Date.now();
    let displayMsg = "";
    let isBlocked = false;

    if (tweetBlockExpiry > now) {
      const remaining = (tweetBlockExpiry - now) / 1000;
      displayMsg = remaining.toFixed(1);
      isBlocked = true;
    } else if (now - lastTweetTime < 15000) {
      const remaining = (15000 - (now - lastTweetTime)) / 1000;
      displayMsg = remaining.toFixed(1);
      isBlocked = true;
    }

    if (timerDisplay) {
      timerDisplay.style.display = isBlocked ? "inline" : "none";
      timerDisplay.textContent = displayMsg;
    }
    
    if (isBlocked && submitBtn) {
      submitBtn.disabled = true;
    }
  }, 1000);
}

function renderPinnedBlogBanner() {
  const banner = document.getElementById("pinned-blog-banner");
  if (!banner) return;

  const pinnedBlog = blogsState.find(b => b.is_pinned);
  if (pinnedBlog) {
    banner.innerHTML = `IMPORTANT! : ${escapeHtml(pinnedBlog.title)}`;
    banner.onclick = () => window.switchToBlog(pinnedBlog.id);
    banner.classList.add("active");
  } else {
    banner.classList.remove("active");
  }
}

function updateView() {
  renderPinnedBlogBanner();
  const viewsList = {
    timeline: document.getElementById("view-timeline"),
    following: document.getElementById("view-following"),
    editProfile: document.getElementById("view-edit-profile"),
    userProfile: document.getElementById("view-user-profile"),
    search: document.getElementById("view-search"),
    hashtag: document.getElementById("view-hashtag"),
    blogAdmin: document.getElementById("view-blog-admin"),
    blogDetail: document.getElementById("view-blog-detail"),
    blogList: document.getElementById("view-blog-list"),
    tweetDetail: document.getElementById("view-tweet-detail"),
    preferences: document.getElementById("view-preferences"),
    notifications: document.getElementById("view-notifications"),
    messages: document.getElementById("view-messages"),
    support: document.getElementById("view-support"),
    bookmarks: document.getElementById("view-bookmarks"),
    trendingList: document.getElementById("view-trending-list")
  };

  const activeView = (viewsList.timeline && viewsList.timeline.classList.contains('active')) ? 'timeline' :
                     (viewsList.following && viewsList.following.classList.contains('active')) ? 'following' :
                     (viewsList.editProfile && viewsList.editProfile.classList.contains('active')) ? 'editProfile' :
                     (viewsList.userProfile && viewsList.userProfile.classList.contains('active')) ? 'userProfile' :
                     (viewsList.search && viewsList.search.classList.contains('active')) ? 'search' : 
                     (viewsList.hashtag && viewsList.hashtag.classList.contains('active')) ? 'hashtag' :
                     (viewsList.blogAdmin && viewsList.blogAdmin.classList.contains('active')) ? 'blogAdmin' :
                     (viewsList.blogDetail && viewsList.blogDetail.classList.contains('active')) ? 'blogDetail' : 
                     (viewsList.blogList && viewsList.blogList.classList.contains('active')) ? 'blogList' : 
                     (viewsList.trendingList && viewsList.trendingList.classList.contains('active')) ? 'trendingList' : 
                     (viewsList.tweetDetail && viewsList.tweetDetail.classList.contains('active')) ? 'tweetDetail' :
                     (viewsList.notifications && viewsList.notifications.classList.contains('active')) ? 'notifications' :
                     (viewsList.preferences && viewsList.preferences.classList.contains('active')) ? 'preferences' :
                     (viewsList.support && viewsList.support.classList.contains('active')) ? 'support' :
                     (viewsList.bookmarks && viewsList.bookmarks.classList.contains('active')) ? 'bookmarks' : 'timeline';

  // Toggle blog sidebar visibility based on current view
  const sidebar = document.querySelector(".app-column-right");
  if (sidebar) {
    const isMobile = window.innerWidth <= 900;
    const hiddenViews = ['search', 'userProfile', 'editProfile', 'following', 'preferences', 'support', 'trendingList'];
    sidebar.style.display = (hiddenViews.includes(activeView) || isMobile) ? 'none' : 'flex';
    
    // Refresh sidebar titles
    const blogHeader = sidebar.querySelector(".sidebar-section-header:first-of-type");
    const trendingHeader = sidebar.querySelector(".sidebar-section-header:last-of-type");
    if (blogHeader) blogHeader.textContent = t('twitterBlog');
    if (trendingHeader) trendingHeader.textContent = t('trendingHashtags');
  }

  const followingBtn = document.getElementById("nav-following-main");
  if (followingBtn) {
    followingBtn.classList.toggle("active", activeView === "following");
    followingBtn.textContent = t('following');
  }

  const supportBtn = document.getElementById("nav-support-dropdown");
  const supportMainBtn = document.getElementById("nav-support-main");
  if (supportBtn) {
    supportBtn.classList.toggle("active", activeView === "support");
  }
  if (supportMainBtn) {
    supportMainBtn.classList.toggle("active", activeView === "support");
  }

  const notifBtn = document.getElementById("notif-btn");
  if (notifBtn) {
    notifBtn.classList.toggle("active", activeView === "notifications");
  }

  const navNotifMobile = document.getElementById("nav-notif-mobile");
  if (navNotifMobile) {
    navNotifMobile.style.background = (activeView === "notifications") ? "rgba(255,255,255,0.3)" : "rgba(0,0,0,0.1)";
  }

  const navSearchMobile = document.getElementById("nav-search-mobile");
  if (navSearchMobile) {
    navSearchMobile.style.background = (activeView === "search") ? "rgba(255,255,255,0.3)" : "rgba(0,0,0,0.1)";
  }

  const navBlogMobile = document.getElementById("nav-blog-mobile");
  if (navBlogMobile) {
    const isBlogView = activeView === "blogList" || activeView === "blogDetail" || activeView === "blogAdmin";
    navBlogMobile.style.background = isBlogView ? "rgba(255,255,255,0.3)" : "rgba(0,0,0,0.1)";
  }

  renderPinnedBlogBanner();

  if (currentUser && currentUser.username === 'snowjelly') {
    const tweetStat = document.getElementById("stat-tweets");
    const userStat = document.getElementById("stat-users");
    if (tweetStat) tweetStat.textContent = tweetsState.filter(t => !t.retweet_of).length;
    if (userStat) userStat.textContent = Object.keys(profilesState).length;
  }

  if (activeView === 'userProfile' && viewingUser) {
    renderUserProfile(viewingUser);
  } else if (activeView === 'search') {
    renderSearchResults();
  } else if (activeView === 'hashtag' && viewingHashtag) {
    renderHashtagPage(viewingHashtag);
  } else if (activeView === 'timeline') {
    renderTimeline(tweetsState);
  } else if (activeView === 'following') {
    renderFollowingTimeline();
  } else if (activeView === 'blogDetail' && window.viewingBlogId) {
    renderBlogDetail(window.viewingBlogId);
  } else if (activeView === 'blogList') {
    renderBlogList();
  } else if (activeView === 'trendingList') {
    renderTrendingListPage();
  } else if (activeView === 'tweetDetail' && viewingTweetId) {
    renderTweetDetail(viewingTweetId);
  } else if (activeView === 'blogAdmin') {
    // Static view
  } else if (activeView === 'notifications') {
    renderNotificationsView();
  } else if (activeView === 'messages') {
    renderMessagesView();
  } else if (activeView === 'preferences') {
    renderPreferencesView();
  } else if (activeView === 'bookmarks') {
    renderBookmarksView();
  }
}

function buildStaticLayout(currentUser) {
  const root = document.getElementById("app-root");

  root.innerHTML = `
    <!-- Admin Panel -->
    <div id="admin-panel" class="admin-panel">
      <div id="admin-panel-header" class="admin-panel-header">
        <span>Admin Controls</span>
        <button class="admin-btn" style="padding: 0 4px;" id="admin-panel-close">×</button>
      </div>
      <div class="admin-panel-content">
        <div class="admin-panel-tabs">
          <button class="admin-tab-btn active" data-tab="admin-tab-tweets">Tweets</button>
          <button class="admin-tab-btn" data-tab="admin-tab-users">Users</button>
          <button class="admin-tab-btn" data-tab="admin-tab-global">Global</button>
          <button class="admin-tab-btn" data-tab="admin-tab-verified">Verified</button>
          <button class="admin-tab-btn" data-tab="admin-tab-room">Room</button>
          <button class="admin-tab-btn" data-tab="admin-tab-presence">Live</button>
        </div>

        <div id="admin-tab-tweets" class="admin-tab-content active">
          <div class="admin-panel-section">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
              <h3>Tweet Controls</h3>
              <label style="font-size: 10px; cursor: pointer; color: #3b88c3; font-weight: bold;">
                <input type="checkbox" id="admin-bulk-toggle" /> Bulk Mode
              </label>
            </div>
            
            <div id="admin-single-edit-section">
              <h4 style="font-size: 11px; margin: 0 0 5px 0; color: #666;">Single Edit</h4>
              <p id="admin-no-selection" style="font-size: 11px; color: #888;">No tweet selected. Click 'Admin Edit' on a post.</p>
              <div id="admin-edit-form" style="display:none">
                <textarea id="admin-edit-text" class="admin-panel-edit-area"></textarea>
                <div style="margin-top: 8px; display: flex; gap: 5px;">
                  <button id="admin-save-btn" class="admin-btn admin-btn-primary">Save</button>
                  <button id="admin-cancel-btn" class="admin-btn">Cancel</button>
                  <button id="admin-delete-btn" class="admin-btn admin-btn-danger" style="margin-left: auto;">Delete</button>
                </div>
              </div>
            </div>

            <div id="admin-bulk-controls" style="display: none; border-top: 1px solid #eee; margin-top: 10px; padding-top: 10px;">
              <h4 style="font-size: 11px; margin: 0 0 5px 0; color: #666;">Bulk Actions (<span id="admin-bulk-count">0</span> selected)</h4>
              <textarea id="admin-bulk-text" class="admin-panel-edit-area" placeholder="New text for all selected..."></textarea>
              <div style="margin-top: 8px; display: flex; gap: 5px;">
                <button id="admin-bulk-edit-btn" class="admin-btn admin-btn-primary">Bulk Edit Text</button>
                <button id="admin-bulk-delete-btn" class="admin-btn admin-btn-danger">Bulk Delete</button>
                <button id="admin-bulk-clear-btn" class="admin-btn">Clear</button>
              </div>
            </div>
          </div>
        </div>

        <div id="admin-tab-users" class="admin-tab-content">
          <div class="admin-panel-section">
            <h3>Ban User</h3>
            <div style="display:flex; flex-direction:column; gap:4px">
              <input type="text" id="admin-ban-username" placeholder="Username or @username" class="admin-input" />
              <div style="display:flex; gap:4px;">
                <select id="admin-ban-type" class="admin-input" style="flex: 1;">
                  <option value="perm">Permanent</option>
                  <option value="temp">Temporary</option>
                </select>
              </div>
              <div id="admin-temp-duration-container" style="display:none; gap:4px;">
                <input type="number" id="admin-ban-duration" placeholder="Time" class="admin-input" style="flex:1" min="1" value="24" />
                <select id="admin-ban-unit" class="admin-input" style="flex:1">
                  <option value="seconds">Seconds</option>
                  <option value="hours" selected>Hours</option>
                  <option value="days">Days</option>
                </select>
              </div>
              <input type="text" id="admin-ban-reason" placeholder="Reason" class="admin-input" />
              <label style="font-size: 11px; display: flex; align-items: center; gap: 5px; cursor: pointer;">
                <input type="checkbox" id="admin-ban-nuke-checkbox" style="width:14px; height:14px;" /> Nuke all tweets on ban
              </label>
              <div id="admin-ban-status" style="font-size:10px; color:#d40d12; min-height:12px;"></div>
              <div style="display:flex; gap:4px">
                <button id="admin-ban-btn" class="admin-btn admin-btn-danger" style="flex:1">Apply Ban</button>
                <button id="admin-test-ban-btn" class="admin-btn" style="flex:1">Preview Ban UI</button>
              </div>
            </div>
          </div>
          <div class="admin-panel-section">
            <h3>Active Bans</h3>
            <ul id="admin-ban-list" style="font-size:10px; list-style:none; padding:0; margin:0;"></ul>
          </div>
        </div>

        <div id="admin-tab-verified" class="admin-tab-content">
          <div class="admin-panel-section">
            <h3>Verify & Badges</h3>
            <div style="display:flex; flex-direction:column; gap:6px">
              <input type="text" id="admin-verify-username" placeholder="Username to verify..." class="admin-input" />
              <div style="display:flex; align-items:center; flex-wrap: wrap; gap:8px; border: 1px solid #eee; padding: 5px; border-radius: 4px;">
                <label style="font-size:11px;"><input type="radio" name="verify-tier" value="regular" checked> Regular</label>
                <label style="font-size:11px;"><input type="radio" name="verify-tier" value="super"> Super</label>
                <label style="font-size:11px;"><input type="radio" name="verify-tier" value="custom" id="admin-verify-tier-custom"> Custom Badge</label>
              </div>
              <div id="admin-badge-select-container" style="display:none; flex-direction: column; gap: 4px;">
                <label style="font-size: 10px; color: #666;">Project Asset or URL:</label>
                <div style="display: flex; gap: 4px;">
                  <input type="text" id="admin-badge-url-input" class="admin-input" placeholder="e.g. badge.png" style="flex: 1;" />
                  <label class="admin-btn" style="padding: 2px 6px; cursor: pointer; display: flex; align-items: center; font-size: 10px; line-height: 1;">
                    Upload...
                    <input type="file" id="admin-badge-file-upload" accept="image/*" style="display: none;" />
                  </label>
                </div>
                <span style="font-size: 9px; color: #888;">Type a project filename or upload a new image.</span>
              </div>
              <input type="text" id="admin-badge-name-input" placeholder="Badge name (hover text)..." class="admin-input" />
              <button id="admin-verify-btn" class="admin-btn admin-btn-primary">Add / Update Badge</button>
            </div>
          </div>
          <div class="admin-panel-section">
            <h3>Assigned Badges</h3>
            <ul id="admin-verified-list" style="font-size:10px; list-style:none; padding:0; margin:0;"></ul>
          </div>
        </div>

        <div id="admin-tab-global" class="admin-tab-content">
          <div class="admin-panel-section">
            <h3>Global Announcement</h3>
            <textarea id="admin-announce-text" class="admin-panel-edit-area" placeholder="Message to all users..."></textarea>
            <button id="admin-announce-btn" class="admin-btn admin-btn-primary" style="width:100%; margin-top:4px">Broadcast</button>
          </div>
          <div class="admin-panel-section">
            <h3>Maintenance</h3>
            <button id="admin-refresh-all-btn" class="admin-btn" style="width:100%; margin-bottom:4px">Force Refresh All Clients</button>
            <button id="admin-nuke-user-btn" class="admin-btn admin-btn-danger" style="width:100%; margin-bottom:4px">Nuke All Tweets (By User)</button>
            <button id="admin-wipe-likes-btn" class="admin-btn admin-btn-danger" style="width:100%">Wipe Current User's Likes (Dev)</button>
          </div>
        </div>

        <div id="admin-tab-room" class="admin-tab-content">
          <div class="admin-panel-section">
            <h3>Room State (JSON)</h3>
            <pre id="admin-room-state-view" style="font-size: 9px; background: #eee; padding: 5px; border-radius: 3px; max-height: 200px; overflow: auto;"></pre>
            <button id="admin-refresh-room-btn" class="admin-btn" style="width:100%; margin-top:5px">Refresh Data</button>
          </div>
        </div>

        <div id="admin-tab-presence" class="admin-tab-content">
          <div class="admin-panel-section">
            <h3>Connected Peers</h3>
            <ul id="admin-peer-list" style="font-size: 10px; list-style: none; padding: 0;"></ul>
          </div>
        </div>

        <div class="admin-panel-section">
          <h3>Quick Stats</h3>
          <div id="admin-stats" style="font-size: 11px;">
            Tweets (No RTs): <span id="stat-tweets">0</span><br/>
            Total Users: <span id="stat-users">0</span>
          </div>
        </div>
      </div>
    </div>



    <!-- Announcement Banner -->
    <div id="global-announcement" class="global-announcement">
      <span id="announcement-text"></span>
      <button onclick="this.parentElement.style.display='none'" style="background:none; border:none; color:white; font-weight:bold; cursor:pointer">×</button>
    </div>

    <div class="app-shell">
      <header class="app-topbar">
        <div class="app-topbar-left">
          <div id="nav-home-logo" style="cursor:pointer; display: flex; align-items: center;">
            <img src="Twitter_logo.png" alt="Twitter" class="app-logo-img" />
          </div>
          <button class="nav-button" id="nav-following-main" style="margin-left: 8px;">${t('following')}</button>
          <button class="nav-button" id="nav-support-main" style="margin-left: 8px;">${t('support')}</button>
          <a href="#" class="mobile-nav-item mobile-only" id="nav-search-mobile"></a>
          <a href="#" class="mobile-nav-item mobile-only" id="nav-blog-mobile"></a>
          <a href="#" class="mobile-nav-item mobile-only" id="nav-notif-mobile" style="position: relative;">
            <div class="notif-badge" id="notif-badge-mobile" style="display: none; top: -5px; right: -5px;">0</div>
          </a>
        </div>
        <div class="app-topbar-right">
          <input class="app-search-input" type="text" placeholder="${t('searchPlaceholder')}" />
          <div id="notif-btn" class="topbar-notif-btn nav-button-desktop-only" style="cursor:pointer; position:relative; display: flex; align-items:center;">
             <div class="notif-badge" id="notif-badge">0</div>
             <img src="notification (2).png" style="width:16px; height:16px; pointer-events:none;" />
          </div>
          <div class="app-topbar-user" id="topbar-user-toggle">
            <span class="dropdown-arrow-mobile">▼</span>
            <div class="app-topbar-avatar" id="topbar-avatar"></div>
            <span id="topbar-username" style="margin-right:4px"></span>
            <div class="user-dropdown">
              <a href="#" class="dropdown-item mobile-only" id="nav-following-dropdown">${t('following')}</a>
              <a href="#" class="dropdown-item" id="nav-profile">${t('myProfile')}</a>
              <a href="#" class="dropdown-item" id="nav-edit-profile">${t('settings')}</a>
              <a href="#" class="dropdown-item" id="nav-support-dropdown">${t('support')}</a>
              <a href="#" class="dropdown-item" id="nav-home">${t('home')}</a>
              <a href="#" class="dropdown-item" id="nav-bookmarks">${t('bookmarks')}</a>
              <a href="#" class="dropdown-item" id="nav-messages-dropdown">${t('messages')}</a>
              <a href="#" class="dropdown-item" id="nav-preferences">${t('preferences')}</a>
              ${(currentUser && currentUser.username === 'snowjelly') ? `
                <a href="#" class="dropdown-item admin-feature" id="nav-blog-admin">Write Blog Post</a>
                <a href="#" class="dropdown-item admin-feature" id="nav-admin-toggle">${t('admin')}</a>
                <a href="#" class="dropdown-item" id="nav-guest-preview">${t('guest')}</a>
              ` : ''}
              <a href="#" class="dropdown-item" onclick="location.reload()">${t('refresh')}</a>
            </div>
          </div>
        </div>
      </header>

      <div id="login-warning-banner" class="login-warning-banner">
        Please log in to your Websim account to use Twitter's features!
      </div>

      <div id="pinned-blog-banner" class="pinned-blog-banner"></div>

      <main class="app-main">
        <section class="app-column-center">
          <!-- Timeline View -->
          <div id="view-timeline" class="view-section active">
            <div id="ban-alert-placeholder" class="ban-alert-message"></div>
            <div class="update-box">
              <div class="update-header">
                <span>${t('mind')}</span>
                <span class="update-char-count" id="char-count">${MAX_TWEET_LENGTH}</span>
              </div>
              <div id="replying-to-indicator" style="display:none; font-size:11px; color:#3b88c3; margin-bottom:4px; align-items:center; gap:5px">
                <span>${t('replyingTo')} <span id="replying-to-handle"></span></span>
                <button id="cancel-reply-btn" style="background:none; border:none; color:#d40d12; cursor:pointer; font-size:10px; padding:0">[${t('cancel')}]</button>
              </div>
              <div id="quoting-indicator" style="display:none; font-size:11px; color:#3b88c3; margin-bottom:4px; align-items:center; gap:5px">
                <span>${t('quoting')} <span id="quoting-handle"></span></span>
                <button id="cancel-quote-btn" style="background:none; border:none; color:#d40d12; cursor:pointer; font-size:10px; padding:0">[${t('cancel')}]</button>
              </div>
              <div class="update-textarea-wrapper">
                <textarea
                  id="update-textarea"
                  class="update-textarea"
                  maxlength="${MAX_TWEET_LENGTH * 2}"
                ></textarea>
              </div>
              <div class="update-footer">
                <label class="update-image-label">
                  <span class="update-image-placeholder">+</span>
                  <span>${t('addMedia')}</span>
                  <input
                    type="file"
                    accept="image/*,video/*,audio/*"
                    id="update-image-input"
                    class="update-image-input"
                  />
                </label>
                <div class="update-actions">
                  <span id="update-cooldown-timer"></span>
                  <span class="update-selected-image" id="selected-image-name"></span>
                  <button class="update-button" id="update-submit" disabled>${t('update')}</button>
                </div>
              </div>
            </div>

            <div class="timeline-header" id="timeline-tabs" style="gap: 5px; justify-content: flex-start;">
              <span class="timeline-tab" data-mode="hot">${t('hot')}</span>
              <span class="timeline-tab" data-mode="verified">${t('verified')}</span>
              <span class="timeline-tab active" data-mode="latest">${t('latest')}</span>
            </div>
            <ul class="timeline-list" id="timeline-list"></ul>
          </div>

          <!-- Following View -->
          <div id="view-following" class="view-section">
            <div class="timeline-header">${t('following')}</div>
            <ul class="timeline-list" id="following-list"></ul>
          </div>

          <!-- Edit Profile View -->
          <div id="view-edit-profile" class="view-section">
            <div class="profile-view profile-edit-container">
              <div class="profile-header-edit">
                <h2>${t('accountProfile')}</h2>
              </div>
              <div class="profile-form-group">
                <label>${t('nickname')}</label>
                <input type="text" id="profile-nickname-input" />
              </div>
              <div class="profile-form-group">
                <label>${t('bio')}</label>
                <textarea id="profile-bio-input" rows="3"></textarea>
              </div>
              <div class="profile-form-group">
                <label>${t('profilePic')}</label>
                <div class="profile-avatar-edit-container">
                  <div class="profile-avatar-preview" id="profile-avatar-preview"></div>
                  <input type="file" id="profile-avatar-input" accept="image/*" />
                </div>
              </div>
              <div class="profile-form-group">
                <label>${t('profileBanner')}</label>
                <div class="profile-banner-preview" id="profile-banner-preview"></div>
                <input type="file" id="profile-banner-input" accept="image/*" />
              </div>
              <button class="profile-save-btn" id="profile-save-btn" style="margin-top:10px">${t('saveChanges')}</button>
            </div>
          </div>

          <!-- User Profile Detail View -->
          <div id="view-user-profile" class="view-section">
            <div id="user-profile-content"></div>
            <ul class="timeline-list" id="user-profile-timeline"></ul>
          </div>

          <!-- Hashtag View -->
          <div id="view-hashtag" class="view-section">
            <div class="timeline-header" style="flex-direction: column; align-items: flex-start; padding: 10px 8px;">
              <div id="hashtag-name" style="font-size: 18px; margin-bottom: 2px;"></div>
              <div id="hashtag-count" style="font-weight: normal; font-size: 12px; color: #666;"></div>
            </div>
            <ul class="timeline-list" id="hashtag-list"></ul>
          </div>

          <!-- Search View -->
          <div id="view-search" class="view-section">
            <div class="timeline-header">
              <span id="search-title">${t('searchResults')}</span>
              <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px">
                <div class="search-tabs">
                  <span class="search-tab" id="search-tab-tweets">${t('searchTweets')}</span>
                  <span class="search-tab" id="search-tab-users">${t('searchUsers')}</span>
                </div>
                <div id="search-mode-toggle" style="font-size: 10px; color: #3b88c3; display: none;">
                  ${t('searchMode')} <span class="search-tab" id="search-mode-normal">${t('modeNormal')}</span> | <span class="search-tab" id="search-mode-exact">${t('modeExact')}</span> | <span class="search-tab" id="search-mode-all">${t('modeAll')}</span>
                </div>
              </div>
            </div>
            <ul class="timeline-list" id="search-results-list"></ul>
          </div>

          <!-- Blog List View -->
          <div id="view-blog-list" class="view-section">
            <div class="timeline-header">${t('blog')}</div>
            <div id="mobile-blog-container" style="padding: 10px; background: #fff; flex: 1; overflow-y: auto;"></div>
          </div>

          <!-- Trending List View Expanded -->
          <div id="view-trending-list" class="view-section">
            <div class="timeline-header">${t('trending')}</div>
            <ul class="timeline-list" id="trending-list-expanded"></ul>
          </div>

          <!-- Blog Detail View -->
          <div id="view-blog-detail" class="view-section">
            <div id="blog-detail-content" class="blog-content-view"></div>
          </div>

          <!-- Tweet Detail / Replies View -->
          <div id="view-tweet-detail" class="view-section">
            <div class="timeline-header" style="display: flex; align-items: center; gap: 10px;">
              <button class="admin-btn" onclick="window.switchToHome()" style="padding: 2px 8px;">← ${t('back')}</button>
              <span id="tweet-detail-title">${t('tweetAndReplies')}</span>
            </div>
            <div id="tweet-detail-original"></div>

            <!-- Detail View Reply Box -->
            <div id="detail-reply-box" class="update-box" style="display:none; background: #e1eef7; border-top: 1px solid #b0c7d9;">
              <div class="update-header">
                <span id="detail-reply-label">${t('replyingTo')} ...</span>
                <span class="update-char-count" id="detail-char-count">${MAX_TWEET_LENGTH}</span>
              </div>
              <div class="update-textarea-wrapper">
                <textarea id="detail-reply-textarea" class="update-textarea" placeholder="${t('tweetYourReply')}"></textarea>
              </div>
              <div class="update-footer">
                <label class="update-image-label">
                  <span class="update-image-placeholder">+</span>
                  <span>${t('addMedia')}</span>
                  <input type="file" accept="image/*,video/*,audio/*" id="detail-reply-image-input" class="update-image-input" />
                </label>
                <div class="update-actions">
                  <span class="update-selected-image" id="detail-selected-image-name"></span>
                  <button class="update-button" id="detail-reply-submit" disabled>${t('reply')}</button>
                </div>
              </div>
            </div>

            <div class="timeline-header" style="background: #d0e2f2; font-size: 11px;">${t('replies')}</div>
            <ul class="timeline-list" id="tweet-detail-replies"></ul>
          </div>

          <!-- Blog Admin View -->
          <div id="view-blog-admin" class="view-section">
            <div class="admin-blog-form">
              <h2>${t('createBlogPost')}</h2>
              <div class="profile-form-group">
                <label>${t('postTitle')}</label>
                <input type="text" id="blog-title-input" placeholder="Enter title..." />
              </div>
              <div class="profile-form-group">
                <label>${t('mainContent')}</label>
                <textarea id="blog-content-input" rows="15" placeholder="Write your blog post here... HTML allowed."></textarea>
              </div>
              <div style="display:flex; gap:10px">
                <button class="profile-save-btn" id="blog-submit-btn">${t('publishBlog')}</button>
                <button class="admin-btn" id="blog-cancel-btn">${t('cancel')}</button>
              </div>
            </div>
          </div>

          <!-- Notifications View -->
          <div id="view-notifications" class="view-section">
             <div class="timeline-header">${t('notifications')}</div>
             <ul class="timeline-list" id="notifications-list"></ul>
          </div>

          <!-- Messages View -->
          <div id="view-messages" class="view-section">
            <div class="timeline-header">${t('directMessages')}</div>
            <div id="dm-view-content" class="dm-view-container">
               <div class="dm-sidebar">
                  <ul class="dm-convo-list" id="dm-convo-list"></ul>
               </div>
               <div class="dm-main-chat">
                  <div id="dm-chat-header" class="dm-chat-header">Select a message</div>
                  <div id="dm-messages-scroll" class="dm-messages-scroll"></div>
                  <div id="dm-input-area" class="dm-input-area" style="display:none">
                    <textarea id="dm-input-textarea" placeholder="${t('typeMessage')}"></textarea>
                    <button id="dm-send-btn" class="dm-send-btn">➔</button>
                  </div>
               </div>
            </div>
          </div>

          <!-- Bookmarks View -->
          <div id="view-bookmarks" class="view-section">
            <div class="timeline-header">${t('bookmarks')}</div>
            <ul class="timeline-list" id="bookmarks-list"></ul>
          </div>

          <!-- Support View -->
          <div id="view-support" class="view-section">
            <div class="profile-view profile-edit-container">
              <div class="profile-header-edit">
                <h2 id="support-title">${t('support')}</h2>
              </div>
              <div class="blog-post-body" style="margin-bottom: 25px; padding: 15px; background: #e1eef7; border: 1px solid #b0c7d9; border-radius: 4px; line-height: 1.5;">
                ${t('supportTippingMsg')}
              </div>
              
              <div class="preferences-form">
                <div class="profile-form-group">
                  <label>${t('tipAmount')}</label>
                  <input type="number" id="tip-amount-input" class="custom-select" style="max-width: 150px;" min="100" max="20000" value="100" step="100" />
                  <span style="font-size: 11px; color: #666; margin-top: 4px;">${t('tipMinMax')}</span>
                </div>
                <div class="profile-form-group" style="margin-top: 15px;">
                  <label>${t('optionalMessage')}</label>
                  <textarea id="tip-message-input" class="update-textarea" style="border: 1px solid #ccc; border-radius: 4px; min-height: 80px;" placeholder="${t('saySomethingNice')}"></textarea>
                </div>
                <div class="preferences-actions">
                  <button class="custom-btn-primary" id="tip-submit-btn">${t('sendSupportTip')}</button>
                  <button class="custom-btn-secondary" onclick="window.switchToHome()">${t('back')}</button>
                </div>
                <div id="tip-status-msg" style="margin-top: 15px; font-size: 13px; font-weight: bold; display: none;"></div>
              </div>
            </div>
          </div>

          <!-- Preferences View -->
          <div id="view-preferences" class="view-section">
            <div class="profile-view profile-edit-container">
              <div class="profile-header-edit">
                <h2>${t('preferences')}</h2>
              </div>
              <div class="preferences-form">
                <div class="profile-form-group">
                  <label>${t('language')}</label>
                  <select id="pref-lang-select" class="custom-select">
                    <option value="en" ${currentLanguage === 'en' ? 'selected' : ''}>English</option>
                    <option value="es" ${currentLanguage === 'es' ? 'selected' : ''}>Español</option>
                    <option value="fr" ${currentLanguage === 'fr' ? 'selected' : ''}>Français</option>
                  </select>
                </div>
                <div class="profile-form-group">
                  <label>${t('uiMode')}</label>
                  <select id="pref-ui-select" class="custom-select">
                    <option value="auto" ${uiMode === 'auto' ? 'selected' : ''}>${t('auto')}</option>
                    <option value="desktop" ${uiMode === 'desktop' ? 'selected' : ''}>${t('desktop')}</option>
                    <option value="mobile" ${uiMode === 'mobile' ? 'selected' : ''}>${t('mobile')}</option>
                  </select>
                </div>
                <div class="profile-form-group" style="flex-direction: row; align-items: center; gap: 10px;">
                  <input type="checkbox" id="pref-dark-checkbox" ${darkMode ? 'checked' : ''} style="width: 18px; height: 18px; cursor: pointer;" />
                  <label for="pref-dark-checkbox" style="cursor: pointer; margin: 0;">${t('darkMode')}</label>
                </div>
                <div class="preferences-actions">
                  <button class="custom-btn-primary" id="pref-save-btn">${t('save')}</button>
                  <button class="custom-btn-secondary" onclick="window.switchToHome()">${t('back')}</button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- Right Sidebar (Trending & Blog) -->
        <aside class="app-column-right">
          <div class="sidebar-section-header clickable-header" onclick="switchView('blogList')">Twitter Blog</div>
          <div class="blog-sidebar-list" id="blog-sidebar-list">
            <!-- Blog items will be injected here -->
          </div>

          <div class="sidebar-section-header clickable-header" style="margin-top: 20px;" onclick="switchView('trendingList')">Trending Hashtags</div>
          <div class="trending-sidebar-list" id="trending-sidebar-list">
            <!-- Trending items will be injected here -->
          </div>
        </aside>
      </main>
    </div>
  `;
}

function attachNavigationHandlers() {
  const homeLogo = document.getElementById("nav-home-logo");
  const navFollowingMain = document.getElementById("nav-following-main");
  const navSupportDropdown = document.getElementById("nav-support-dropdown");
  const navSupportMain = document.getElementById("nav-support-main");
  const navBlogMobile = document.getElementById("nav-blog-mobile");
  const navSearchMobile = document.getElementById("nav-search-mobile");
  const navHome = document.getElementById("nav-home");
  const navMessagesDropdown = document.getElementById("nav-messages-dropdown");
  const navProfile = document.getElementById("nav-profile");
  const userToggle = document.getElementById("topbar-user-toggle");
  const searchInput = document.querySelector(".app-search-input");

  window.switchToProfile = (username) => {
    viewingUser = username;
    switchView("userProfile");
  };

  window.switchToHashtag = (tag) => {
    viewingHashtag = tag.replace(/^#/, '');
    switchView("hashtag");
  };

  window.switchToTweetDetail = (id, forceShowReply = false) => {
    viewingTweetId = id;
    detailViewForceShowReply = forceShowReply;
    switchView("tweetDetail");
  };

  window.openDMWith = (username) => {
    if (isUnauthenticated || isGuestView) {
      alert("Please log in to send messages.");
      return;
    }
    viewingDMUser = username;
    switchView("messages");
    renderMessagesView();
  };

  window.selectDMConversation = (username) => {
    viewingDMUser = username;
    renderMessagesView();
  };

  window.switchToSearch = (query, type = "tweets") => {
    if (query && query.startsWith('#') && query.length > 1) {
      window.switchToHashtag(query);
      return;
    }
    searchParams = { ...searchParams, query, type };
    switchView("search");
  };

  window.showRetweetChoice = (tweetId) => {
    return new Promise((resolve) => {
      const modal = document.getElementById("retweet-modal");
      const normalBtn = document.getElementById("retweet-modal-normal");
      const quoteBtn = document.getElementById("retweet-modal-quote");
      const cancelBtn = document.getElementById("retweet-modal-cancel");

      modal.classList.add("active");

      const cleanup = (choice) => {
        modal.classList.remove("active");
        normalBtn.onclick = null;
        quoteBtn.onclick = null;
        cancelBtn.onclick = null;
        resolve(choice);
      };

      normalBtn.onclick = () => cleanup('normal');
      quoteBtn.onclick = () => cleanup('quote');
      cancelBtn.onclick = () => cleanup('cancel');
    });
  };

  searchInput.addEventListener("keypress", (e) => {
    if (e.key === "Enter") {
      const query = searchInput.value.trim();
      if (query) {
        window.switchToSearch(query);
      }
    }
  });

  document.getElementById("search-tab-tweets").addEventListener("click", () => {
    searchParams.type = "tweets";
    renderSearchResults();
  });

  document.getElementById("search-tab-users").addEventListener("click", () => {
    searchParams.type = "users";
    renderSearchResults();
  });

  document.getElementById("search-mode-normal").addEventListener("click", () => {
    searchParams.matchMode = "normal";
    renderSearchResults();
  });

  document.getElementById("search-mode-exact").addEventListener("click", () => {
    searchParams.matchMode = "exact";
    renderSearchResults();
  });

  document.getElementById("search-mode-all").addEventListener("click", () => {
    searchParams.matchMode = "all";
    renderSearchResults();
  });

  homeLogo.addEventListener("click", () => switchView("timeline"));
  
  // Attach Sidebar Header Listeners for Translation and Navigation
  const blogSidebarHeader = document.querySelector(".app-column-right .sidebar-section-header:first-of-type");
  if (blogSidebarHeader) {
    blogSidebarHeader.textContent = t('twitterBlog');
    blogSidebarHeader.onclick = () => switchView('blogList');
  }

  const trendingSidebarHeader = document.querySelector(".app-column-right .sidebar-section-header:last-of-type");
  if (trendingSidebarHeader) {
    trendingSidebarHeader.textContent = t('trendingHashtags');
    trendingSidebarHeader.onclick = () => switchView('trendingList');
  }

  if (navFollowingMain) {
    navFollowingMain.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("following");
    });
  }

  if (navSupportDropdown) {
    navSupportDropdown.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("support");
    });
    navSupportDropdown.textContent = t('support');
  }

  if (navSupportMain) {
    navSupportMain.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("support");
    });
    navSupportMain.textContent = t('support');
  }

  // Language update for trending header
  const trendingHeader = document.querySelector(".app-column-right .sidebar-section-header:last-of-type");
  if (trendingHeader) trendingHeader.textContent = t('trending');

  const navFollowingDropdown = document.getElementById("nav-following-dropdown");
  if (navFollowingDropdown) {
    navFollowingDropdown.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("following");
    });
  }
  if (navBlogMobile) {
    navBlogMobile.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("blogList");
    });
  }
  if (navSearchMobile) {
    navSearchMobile.addEventListener("click", (e) => {
      e.preventDefault();
      window.switchToSearch("");
    });
  }
  navHome.addEventListener("click", (e) => { e.preventDefault(); switchView("timeline"); });
  if (navMessagesDropdown) {
    navMessagesDropdown.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("messages");
    });
  }
  navProfile.addEventListener("click", (e) => { 
    e.preventDefault(); 
    switchToProfile(currentUser.username);
  });

  const navEditProfile = document.getElementById("nav-edit-profile");
  navEditProfile.addEventListener("click", (e) => {
    e.preventDefault();
    switchView("editProfile");
  });

  // Timeline Tab Handlers
  document.addEventListener('click', (e) => {
    const tab = e.target.closest('.timeline-tab');
    if (tab) {
      timelineMode = tab.dataset.mode;
      renderTimeline(tweetsState);
    }
  });

  window.deleteNotification = async (id) => {
    try {
      await notificationsCollection.delete(id);
    } catch (err) {
      console.error("Failed to delete notification:", err);
    }
  };

  const navBookmarks = document.getElementById("nav-bookmarks");
  if (navBookmarks) {
    navBookmarks.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("bookmarks");
    });
  }

  const navPrefs = document.getElementById("nav-preferences");
  if (navPrefs) {
    navPrefs.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("preferences");
    });
  }

  const navBlogAdmin = document.getElementById("nav-blog-admin");
  if (navBlogAdmin) {
    navBlogAdmin.addEventListener("click", (e) => {
      e.preventDefault();
      if (isGuestView) return;
      switchView("blogAdmin");
    });
  }

  const notifBtn = document.getElementById("notif-btn");
  if (notifBtn) {
    notifBtn.onclick = () => {
      if (isUnauthenticated || isGuestView) return;
      switchView("notifications");
    };
  }

  const navNotifMobile = document.getElementById("nav-notif-mobile");
  if (navNotifMobile) {
    navNotifMobile.onclick = (e) => {
      e.preventDefault();
      if (isUnauthenticated || isGuestView) return;
      switchView("notifications");
    };
  }

  const tipSubmitBtn = document.getElementById("tip-submit-btn");
  if (tipSubmitBtn) {
    tipSubmitBtn.onclick = async () => {
      if (isUnauthenticated || isGuestView) {
        alert("Please log in to support the project.");
        return;
      }

      const amountInput = document.getElementById("tip-amount-input");
      const messageInput = document.getElementById("tip-message-input");
      const statusMsg = document.getElementById("tip-status-msg");
      const amount = parseInt(amountInput.value);
      const message = messageInput.value.trim();

      if (isNaN(amount) || amount < 100 || amount > 20000) {
        alert("Please enter a valid amount between 100 and 20,000 credits.");
        return;
      }

      tipSubmitBtn.disabled = true;
      tipSubmitBtn.textContent = "Processing...";
      statusMsg.style.display = "none";

      try {
        const finalContent = message ? `Support Tip: ${message}` : `Sent a support tip of ${amount} credits!`;
        
        // Using websim.postComment with credits to support the creator
        await window.websim.postComment({
          content: finalContent,
          credits: amount
        });

        statusMsg.style.color = "#1c801c";
        statusMsg.textContent = t('tipSuccess');
        statusMsg.style.display = "block";
        messageInput.value = "";
        
      } catch (err) {
        console.error("Tip failed:", err);
        statusMsg.style.color = "#d40d12";
        statusMsg.textContent = t('tipError');
        statusMsg.style.display = "block";
      } finally {
        tipSubmitBtn.disabled = false;
        tipSubmitBtn.textContent = t('sendSupportTip');
      }
    };
  }



  const guestToggle = document.getElementById("nav-guest-preview");
  if (guestToggle) {
    guestToggle.addEventListener("click", (e) => {
      e.preventDefault();
      isGuestView = !isGuestView;
      // We keep the label as "Guest" per request, but we might want to show state somehow.
      // For now, just toggling behavior.
      
      if (isGuestView) {
        isAdminMode = false;
        document.getElementById("admin-panel").classList.remove("active");
      }
      
      document.body.classList.toggle("guest-view-active", isGuestView);
      updateView();
      updateHeaderDisplay();
    });
  }

  const adminToggle = document.getElementById("nav-admin-toggle");
  if (adminToggle) {
    adminToggle.addEventListener("click", (e) => {
      e.preventDefault();
      isAdminMode = !isAdminMode;
      document.getElementById("admin-panel").classList.toggle("active", isAdminMode);
      updateView(); // Refresh tweets to show/hide admin buttons
    });
  }

  // Global link handler for scrolling to top
  document.addEventListener("click", (e) => {
    const link = e.target.closest("a");
    if (link && (link.getAttribute("href") === "#" || link.getAttribute("onclick"))) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  // Lightbox logic
  const lightboxModal = document.getElementById("lightbox-modal");
  const lightboxImg = document.getElementById("lightbox-img");
  const lightboxClose = document.getElementById("lightbox-close");

  const closeLightbox = () => {
    lightboxModal.style.display = "none";
  };

  lightboxClose.onclick = closeLightbox;
  lightboxModal.onclick = (e) => {
    if (e.target === lightboxModal) closeLightbox();
  };

  window.openLightbox = (src) => {
    lightboxImg.src = src;
    lightboxModal.style.display = "flex";
  };

  // Mobile toggle logic
  userToggle.addEventListener("click", (e) => {
    if (window.innerWidth <= 640) {
      userToggle.classList.toggle("active");
      e.stopPropagation();
    }
  });

  document.addEventListener("click", () => {
    userToggle.classList.remove("active");
  });
}

function attachProfileHandlers() {
  const saveBtn = document.getElementById("profile-save-btn");
  const nickInput = document.getElementById("profile-nickname-input");
  const bioInput = document.getElementById("profile-bio-input");
  const avatarInput = document.getElementById("profile-avatar-input");
  const bannerInput = document.getElementById("profile-banner-input");
  const preview = document.getElementById("profile-avatar-preview");
  const bannerPreview = document.getElementById("profile-banner-preview");

  let pendingAvatarFile = null;
  let pendingBannerFile = null;

  avatarInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) {
      if (file.size > MAX_FILE_SIZE) {
        alert("Profile picture must be under 4MB.");
        avatarInput.value = "";
        return;
      }
      pendingAvatarFile = file;
      const reader = new FileReader();
      reader.onload = (ev) => {
        preview.style.backgroundImage = `url('${ev.target.result}')`;
      };
      reader.readAsDataURL(file);
    }
  });

  bannerInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) {
      if (file.size > MAX_FILE_SIZE) {
        alert("Banner image must be under 4MB.");
        bannerInput.value = "";
        return;
      }
      pendingBannerFile = file;
      const reader = new FileReader();
      reader.onload = (ev) => {
        bannerPreview.style.backgroundImage = `url('${ev.target.result}')`;
      };
      reader.readAsDataURL(file);
    }
  });

  saveBtn.addEventListener("click", async () => {
    if (!currentProfile) return;
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";

    try {
      let avatarUrl = currentProfile.avatarUrl;
      if (pendingAvatarFile) {
        avatarUrl = await window.websim.upload(pendingAvatarFile);
      }

      let bannerUrl = currentProfile.bannerUrl;
      if (pendingBannerFile) {
        bannerUrl = await window.websim.upload(pendingBannerFile);
      }

      await profilesCollection.update(currentProfile.id, {
        nickname: nickInput.value,
        bio: bioInput.value,
        avatarUrl: avatarUrl,
        bannerUrl: bannerUrl
      });
      
      currentProfile.nickname = nickInput.value;
      currentProfile.bio = bioInput.value;
      currentProfile.avatarUrl = avatarUrl;
      currentProfile.bannerUrl = bannerUrl;
      
      updateHeaderDisplay();
      alert("Profile updated!");
    } catch (err) {
      console.error("Profile update failed:", err);
      alert("Failed to save profile.");
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save changes";
      pendingAvatarFile = null;
      pendingBannerFile = null;
    }
  });
}

function initAdminPanel() {
  const panel = document.getElementById("admin-panel");
  const header = document.getElementById("admin-panel-header");
  const closeBtn = document.getElementById("admin-panel-close");
  const saveBtn = document.getElementById("admin-save-btn");
  const cancelBtn = document.getElementById("admin-cancel-btn");
  const deleteBtn = document.getElementById("admin-delete-btn");
  const editText = document.getElementById("admin-edit-text");
  
  const bulkToggle = document.getElementById("admin-bulk-toggle");
  const bulkControls = document.getElementById("admin-bulk-controls");
  const bulkCount = document.getElementById("admin-bulk-count");
  const bulkText = document.getElementById("admin-bulk-text");
  const bulkEditBtn = document.getElementById("admin-bulk-edit-btn");
  const bulkDeleteBtn = document.getElementById("admin-bulk-delete-btn");
  const bulkClearBtn = document.getElementById("admin-bulk-clear-btn");

  bulkToggle.onchange = () => {
    isAdminBulkMode = bulkToggle.checked;
    bulkControls.style.display = isAdminBulkMode ? "block" : "none";
    if (!isAdminBulkMode) adminSelectedTweetIds.clear();
    updateView();
  };

  bulkClearBtn.onclick = () => {
    adminSelectedTweetIds.clear();
    bulkCount.textContent = "0";
    updateView();
  };

  bulkDeleteBtn.onclick = async () => {
    if (adminSelectedTweetIds.size === 0) return;
    const confirmed = await showCustomConfirm(`Admin: PERMANENTLY delete ${adminSelectedTweetIds.size} selected tweets? This cannot be undone.`);
    if (confirmed) {
      const ids = Array.from(adminSelectedTweetIds);
      for (const id of ids) {
        try { await tweetsCollection.delete(id); } catch(e) {}
      }
      adminSelectedTweetIds.clear();
      document.getElementById("admin-bulk-count").textContent = "0";
      alert("Bulk deletion complete.");
      updateView();
    }
  };

  bulkEditBtn.onclick = async () => {
    const text = bulkText.value.trim();
    if (!text || adminSelectedTweetIds.size === 0) return;
    const confirmed = await showCustomConfirm(`Admin: Update ${adminSelectedTweetIds.size} tweets with new text?`);
    if (confirmed) {
      const ids = Array.from(adminSelectedTweetIds);
      for (const id of ids) {
        try { await tweetsCollection.update(id, { text }); } catch(e) {}
      }
      bulkText.value = "";
      alert("Bulk update complete!");
      updateView();
    }
  };

  const banBtn = document.getElementById("admin-ban-btn");
  const testBanBtn = document.getElementById("admin-test-ban-btn");
  const banUsernameInput = document.getElementById("admin-ban-username");
  const banTypeInput = document.getElementById("admin-ban-type");
  const banReasonInput = document.getElementById("admin-ban-reason");
  const banDurationInput = document.getElementById("admin-ban-duration");
  const banUnitInput = document.getElementById("admin-ban-unit");
  const tempContainer = document.getElementById("admin-temp-duration-container");
  const banStatus = document.getElementById("admin-ban-status");

  const verifyBtn = document.getElementById("admin-verify-btn");
  const verifyInput = document.getElementById("admin-verify-username");
  const verifyNameInput = document.getElementById("admin-badge-name-input");

  const announceBtn = document.getElementById("admin-announce-btn");
  const announceText = document.getElementById("admin-announce-text");
  const refreshAllBtn = document.getElementById("admin-refresh-all-btn");
  const nukeBtn = document.getElementById("admin-nuke-user-btn");

  // Tab logic
  document.querySelectorAll('.admin-tab-btn').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.admin-tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.admin-tab-content').forEach(c => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
    };
  });
  
  // Close logic
  closeBtn.onclick = () => {
    isAdminMode = false;
    panel.classList.remove("active");
    const toggle = document.getElementById("nav-admin-toggle");
    if (toggle) toggle.textContent = "Admin Panel: OFF";
    updateView();
  };

  // Draggable logic
  let pos1 = 0, pos2 = 0, pos3 = 0, pos4 = 0;
  header.onmousedown = dragMouseDown;

  function dragMouseDown(e) {
    e.preventDefault();
    pos3 = e.clientX;
    pos4 = e.clientY;
    document.onmouseup = closeDragElement;
    document.onmousemove = elementDrag;
  }

  function elementDrag(e) {
    e.preventDefault();
    pos1 = pos3 - e.clientX;
    pos2 = pos4 - e.clientY;
    pos3 = e.clientX;
    pos4 = e.clientY;
    panel.style.top = (panel.offsetTop - pos2) + "px";
    panel.style.left = (panel.offsetLeft - pos1) + "px";
    panel.style.right = 'auto'; // Break the "right: 20px" constraint
  }

  function closeDragElement() {
    document.onmouseup = null;
    document.onmousemove = null;
  }

  // Edit logic
  saveBtn.onclick = async () => {
    if (!adminSelectedTweetId) return;
    try {
      await tweetsCollection.update(adminSelectedTweetId, { text: editText.value });
      adminSelectedTweetId = null;
      document.getElementById("admin-edit-form").style.display = "none";
      document.getElementById("admin-no-selection").style.display = "block";
    } catch (err) {
      alert("Admin update failed.");
    }
  };

  cancelBtn.onclick = () => {
    adminSelectedTweetId = null;
    document.getElementById("admin-edit-form").style.display = "none";
    document.getElementById("admin-no-selection").style.display = "block";
  };

  deleteBtn.onclick = async () => {
    if (!adminSelectedTweetId) return;
    const confirmed = await showCustomConfirm(t('confirmDeleteTweet'));
    if (confirmed) {
      try {
        await tweetsCollection.delete(adminSelectedTweetId);
        adminSelectedTweetId = null;
        document.getElementById("admin-edit-form").style.display = "none";
        document.getElementById("admin-no-selection").style.display = "block";
      } catch (err) {
        alert("Admin delete failed.");
      }
    }
  };

  // Show/hide temp duration inputs
  banTypeInput.onchange = () => {
    tempContainer.style.display = (banTypeInput.value === 'temp') ? 'flex' : 'none';
  };

  // Ban User
  banBtn.onclick = async () => {
    banStatus.textContent = "";
    let username = banUsernameInput.value.trim();
    if (!username) return (banStatus.textContent = "Error: Enter a username");

    // Support @username
    username = username.replace(/^@/, '');
    
    // Prevent self-ban (Admin safety)
    if (username === currentUser.username) {
      return (banStatus.textContent = "Error: You cannot ban yourself.");
    }

    // Ensure we are banning by username only (no IP or CIDR logic)

    // Verify user exists in profiles or has tweeted
    const userExists = profilesState[username] || tweetsState.some(t => t.username === username);
    if (!userExists) {
      return (banStatus.textContent = `Error: User "${username}" not found.`);
    }

    const type = banTypeInput.value;
    const reason = banReasonInput.value.trim() || "Violation of terms";
    let expires_at = null;

    if (type === 'temp') {
      const duration = parseInt(banDurationInput.value);
      const unit = banUnitInput.value;
      if (isNaN(duration) || duration <= 0) {
        return (banStatus.textContent = "Error: Invalid duration.");
      }
      expires_at = dayjs().add(duration, unit).toISOString();
    }

    const confirmMsg = `Are you sure you want to ${type === 'perm' ? 'PERMANENTLY' : 'TEMPORARILY'} ban @${username}?\nReason: ${reason}`;
    if (!(await showCustomConfirm(confirmMsg))) return;

    try {
      banBtn.disabled = true;
      // Nuke logic removed per user request: "Keep all database entries"
      
      // Use target_username so it shows correctly in Active Bans list
      await bansCollection.create({ target_username: username, type, reason, expires_at });

      // Broadcast ban event for immediate enforcement
      room.send({
        type: 'user_banned',
        target: username,
        reason: reason,
        banType: type,
        expires_at: expires_at
      });

      alert(`Successfully banned @${username}`);
      banUsernameInput.value = "";
      banReasonInput.value = "";
      banStatus.textContent = "";
    } catch (err) { 
      banStatus.textContent = "Error: Ban operation failed.";
    } finally {
      banBtn.disabled = false;
    }
  };

  testBanBtn.onclick = () => {
    window.isPreviewingBan = true;
    showBanScreen({
      type: 'temp',
      reason: 'This is a test ban preview. Only admins see the "Close" button.',
      expires_at: dayjs().add(1, 'hour').toISOString()
    });
  };

  // Verified Logic
  const badgeSelectContainer = document.getElementById("admin-badge-select-container");
  const tierRadios = document.getElementsByName("verify-tier");
  
  tierRadios.forEach(radio => {
    radio.addEventListener('change', () => {
      badgeSelectContainer.style.display = (radio.value === 'custom') ? 'flex' : 'none';
    });
  });

  const badgeFileInput = document.getElementById("admin-badge-file-upload");
  const badgeUrlInput = document.getElementById("admin-badge-url-input");

  badgeFileInput.onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      badgeUrlInput.value = "Uploading...";
      const url = await window.websim.upload(file);
      badgeUrlInput.value = url;
    } catch (err) {
      badgeUrlInput.value = "";
      alert("Badge upload failed.");
    }
  };

  verifyBtn.onclick = async () => {
    const username = verifyInput.value.trim().replace(/^@/, '');
    const tier = document.querySelector('input[name="verify-tier"]:checked').value;
    const badgeUrl = badgeUrlInput.value.trim();
    const badgeName = verifyNameInput.value.trim();
    
    if (!username) return;
    
    const existing = verifiedState.find(v => v.target_username.toLowerCase() === username.toLowerCase());
    const updateData = { 
      tier: tier, 
      badge_url: tier === 'custom' ? badgeUrl : null,
      badge_name: badgeName || null
    };

    if (existing) {
      if (confirm(`User already has a badge (${existing.tier}). Update to ${tier}${tier === 'custom' ? ' (' + badgeUrl + ')' : ''}?`)) {
        try {
          await verifiedCollection.update(existing.id, updateData);
          verifyInput.value = "";
          verifyNameInput.value = "";
          badgeUrlInput.value = "";
        } catch(e) { alert("Failed to update verification."); }
      }
      return;
    }
    
    try {
      await verifiedCollection.create({ target_username: username, ...updateData });
      verifyInput.value = "";
      verifyNameInput.value = "";
      badgeUrlInput.value = "";
    } catch (e) {
      alert("Failed to verify user.");
    }
  };

  // Announcement
  announceBtn.onclick = () => {
    const text = announceText.value.trim();
    if (!text) return;
    room.send({ type: 'announcement', text });
    announceText.value = "";
    alert("Announcement sent!");
  };

  refreshAllBtn.onclick = async () => {
    if (await showCustomConfirm("Force refresh all connected users?")) {
      room.send({ type: 'force_refresh' });
    }
  };

  nukeBtn.style.display = "none"; // Nuke functionality disabled per user request

  const wipeLikesBtn = document.getElementById("admin-wipe-likes-btn");
  wipeLikesBtn.onclick = async () => {
    if (await showCustomConfirm("Wipe all YOUR likes? (For testing purposes)")) {
      const myLikes = likesState.filter(l => l.username === currentUser.username);
      for (const l of myLikes) {
        try { await likesCollection.delete(l.id); } catch(e) {}
      }
      alert("Wiped " + myLikes.length + " likes.");
    }
  };

  const refreshRoomBtn = document.getElementById("admin-refresh-room-btn");
  const roomStateView = document.getElementById("admin-room-state-view");
  const updateRoomView = () => {
    roomStateView.textContent = JSON.stringify(room.roomState, null, 2);
  };
  refreshRoomBtn.onclick = updateRoomView;

  // Initial update and subscribe for room state tab
  room.subscribeRoomState(updateRoomView);

  // Peer list update
  const peerListEl = document.getElementById("admin-peer-list");
  const updatePeerList = () => {
    if (!peerListEl) return;
    peerListEl.innerHTML = Object.entries(room.peers).map(([id, peer]) => `
      <li style="padding: 3px 0; border-bottom: 1px solid #eee; display: flex; justify-content: space-between;">
        <span>@${peer.username} ${id === room.clientId ? '(You)' : ''}</span>
        <span style="color: #888; font-size: 8px;">${id}</span>
      </li>
    `).join("");
  };
  room.subscribePresence(updatePeerList);
}

function updateAdminBanList() {
  const listEl = document.getElementById("admin-ban-list");
  if (!listEl) return;
  listEl.innerHTML = bansState.map(ban => `
    <li style="display:flex; justify-content:space-between; align-items:center; padding:2px 0; border-bottom:1px solid #eee">
      <span>@${ban.target_username || 'unknown'} (${ban.type})</span>
      <button class="admin-btn" style="padding:0 4px; height:18px" onclick="unbanUser('${ban.id}')">Unban</button>
    </li>
  `).join("");
}

function updateAdminVerifiedList() {
  const listEl = document.getElementById("admin-verified-list");
  if (!listEl) return;
  listEl.innerHTML = verifiedState.map(v => {
    const tierDisplay = v.tier === 'custom' ? `custom: ${v.badge_url}` : v.tier;
    return `
      <li style="display:flex; justify-content:space-between; align-items:center; padding:2px 0; border-bottom:1px solid #eee">
        <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 200px;">@${v.target_username} (${tierDisplay})</span>
        <button class="admin-btn" style="padding:0 4px; height:18px; flex-shrink:0" onclick="unverifyUser('${v.id}')">Remove</button>
      </li>
    `;
  }).join("");
}

window.unverifyUser = async (id) => {
  try {
    await verifiedCollection.delete(id);
  } catch (err) { alert("Operation failed"); }
};

window.unbanUser = async (id) => {
  try {
    await bansCollection.delete(id);
    alert("User unbanned");
  } catch (err) { alert("Unban failed"); }
};

function showBanScreen(ban) {
  const length = ban.type === 'perm' ? (currentLanguage === 'es' ? 'Permanentemente' : currentLanguage === 'fr' ? 'Permanemment' : 'Permanently') : dayjs(ban.expires_at).fromNow(true);
  const reason = ban.reason || "Violation of terms";
  
  const alertPlaceholder = document.getElementById("ban-alert-placeholder");
  if (alertPlaceholder) {
    alertPlaceholder.textContent = `${t('bannedForReason')} ${length}. ${t('reasonLabel')} ${reason}`;
  }
  
  document.body.classList.add("is-banned");

  // Fix: Force close dropdown when banned
  const userToggle = document.getElementById("topbar-user-toggle");
  if (userToggle) userToggle.classList.remove("active");
  
  // Unblur and unlock everything else, CSS will handle the restrictions
  const appRoot = document.getElementById("app-root");
  if (appRoot) {
    appRoot.style.pointerEvents = "auto";
    appRoot.style.filter = "none";
  }

  // Handle Admin Preview Dismissal
  if (window.isPreviewingBan && currentUser.username === 'snowjelly') {
     console.log("Admin is previewing ban mode. Restrictions are active via CSS.");
     // In a real scenario we might add a toggle button to the topbar for admins to escape, 
     // but for now they can just refresh to clear the preview flag.
  }
}

function hideBanScreen() {
  window.isPreviewingBan = false;
  document.body.classList.remove("is-banned");
}

function showAnnouncement(text) {
  const banner = document.getElementById("global-announcement");
  const textEl = document.getElementById("announcement-text");
  const closeBtn = banner.querySelector('button');
  if (closeBtn) closeBtn.style.color = '#333';
  textEl.textContent = `IMPORTANT: ${text}`;
  banner.style.display = "flex";
  // Auto hide after 20s
  setTimeout(() => {
    banner.style.display = "none";
  }, 20000);
}

window.adminSelectTweet = (id) => {
  const tweet = tweetsState.find(t => t.id === id);
  if (!tweet) return;
  adminSelectedTweetId = id;
  document.getElementById("admin-edit-form").style.display = "block";
  document.getElementById("admin-no-selection").style.display = "none";
  document.getElementById("admin-edit-text").value = tweet.text;
  document.getElementById("admin-edit-text").focus();
};

function attachUpdateBoxHandlers(currentUser) {
  const textarea = document.getElementById("update-textarea");
  const charCount = document.getElementById("char-count");
  const submitBtn = document.getElementById("update-submit");
  const imageInput = document.getElementById("update-image-input");
  const selectedImageName = document.getElementById("selected-image-name");
  const replyingIndicator = document.getElementById("replying-to-indicator");
  const replyingHandleSpan = document.getElementById("replying-to-handle");
  const cancelReplyBtn = document.getElementById("cancel-reply-btn");
  const quotingIndicator = document.getElementById("quoting-indicator");
  const quotingHandleSpan = document.getElementById("quoting-handle");
  const cancelQuoteBtn = document.getElementById("cancel-quote-btn");

  let selectedFile = null;
  let isSubmitting = false;

  function updateIndicators() {
    if (replyingTo) {
      replyingIndicator.style.display = "flex";
      replyingHandleSpan.textContent = replyingTo.handle;
    } else {
      replyingIndicator.style.display = "none";
    }
    
    if (quotingId) {
      const quotedTweet = tweetsState.find(t => t.id === quotingId);
      quotingIndicator.style.display = "flex";
      quotingHandleSpan.textContent = quotedTweet ? quotedTweet.username : "someone";
    } else {
      quotingIndicator.style.display = "none";
    }
  }

  window.setReplyingTo = (id, handle) => {
    replyingTo = { id, handle };
    quotingId = null; // Mutually exclusive
    window.scrollTo({ top: 0, behavior: 'smooth' });
    textarea.value = "";
    textarea.focus();
    updateIndicators();
    updateStateFromInput();
  };

  window.setQuoting = (id) => {
    quotingId = id;
    replyingTo = null; // Mutually exclusive
    const quotedTweet = tweetsState.find(t => t.id === id);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    textarea.value = "";
    textarea.focus();
    updateIndicators();
    updateStateFromInput();
  };

  cancelReplyBtn.onclick = () => {
    replyingTo = null;
    updateIndicators();
    updateStateFromInput();
  };

  cancelQuoteBtn.onclick = () => {
    quotingId = null;
    updateIndicators();
    updateStateFromInput();
  };

  function updateStateFromInput() {
    const text = (textarea.value || "").trim();
    const remaining = MAX_TWEET_LENGTH - text.length;
    charCount.textContent = remaining;
    charCount.classList.toggle("over", remaining < 0);

    const now = Date.now();
    const isGlobalBlocked = now < tweetBlockExpiry;
    const isCooldownBlocked = now - lastTweetTime < 15000;
    
    const canSubmit = !isSubmitting && text.length > 0 && remaining >= 0 && !isGlobalBlocked && !isCooldownBlocked;
    submitBtn.disabled = !canSubmit;
  }

  textarea.addEventListener("input", updateStateFromInput);

  imageInput.addEventListener("change", () => {
    const file = imageInput.files && imageInput.files[0];
    if (file && file.size > MAX_FILE_SIZE) {
      alert("File is too large. Max size is 25MB.");
      imageInput.value = "";
      return;
    }
    selectedFile = file || null;
    selectedImageName.textContent = selectedFile ? selectedFile.name : "";
  });

  submitBtn.addEventListener("click", async () => {
    if (submitBtn.disabled || isSubmitting) return;

    const now = Date.now();
    
    // Rate Limiting Logic
    recentTweetTimestamps = recentTweetTimestamps.filter(ts => now - ts < 30000);
    if (recentTweetTimestamps.length >= 5) {
      tweetBlockExpiry = now + (3 * 60 * 1000); // 3 minutes
      localStorage.setItem('twitter_block_expiry', tweetBlockExpiry.toString());
      updateStateFromInput();
      alert("You are posting too fast! Please wait 3 minutes.");
      return;
    }
    recentTweetTimestamps.push(now);

    const text = (textarea.value || "").trim();
    if (!text || text.length > MAX_TWEET_LENGTH) return;

    const censorship = checkCensorship(text);
    if (!censorship.allowed) {
      alert("Your tweet contains forbidden language and cannot be posted.");
      return;
    }

    isSubmitting = true;
    submitBtn.disabled = true;
    const originalText = submitBtn.textContent;
    submitBtn.textContent = "uploading...";

    let mediaUrl = null;
    let mediaType = 'image';

    try {
      if (selectedFile) {
        if (selectedFile.type.startsWith('video/')) mediaType = 'video';
        else if (selectedFile.type.startsWith('audio/')) mediaType = 'audio';
        else mediaType = 'image';
        
        mediaUrl = await window.websim.upload(selectedFile);
      }

      const newTweet = await tweetsCollection.create({
        text,
        mediaUrl,
        mediaType,
        parent_id: replyingTo ? replyingTo.id : null,
        quote_id: quotingId
      });

      // Notify parent tweet owner if it's a reply
      if (replyingTo) {
        const parentTweet = tweetsState.find(t => t.id === replyingTo.id);
        if (parentTweet && parentTweet.username !== currentUser.username) {
          await notificationsCollection.create({
            type: 'reply',
            from_username: currentUser.username,
            target_username: parentTweet.username,
            tweet_id: parentTweet.id,
            action_tweet_id: newTweet.id
          });
        }
      }

      textarea.value = "";
      replyingTo = null;
      quotingId = null;
      lastTweetTime = Date.now();
      updateIndicators();
      selectedFile = null;
      imageInput.value = "";
      selectedImageName.textContent = "";
    } catch (err) {
      console.error("Error creating tweet:", err);
      alert("Failed to post tweet. Please try again.");
    } finally {
      isSubmitting = false;
      submitBtn.textContent = originalText;
      updateStateFromInput();
    }
  });

  updateStateFromInput();

  // Blog Admin handlers
  const blogTitleInput = document.getElementById("blog-title-input");
  const blogContentInput = document.getElementById("blog-content-input");
  const blogSubmitBtn = document.getElementById("blog-submit-btn");
  const blogCancelBtn = document.getElementById("blog-cancel-btn");

  if (blogSubmitBtn) {
    blogSubmitBtn.onclick = async () => {
      const title = blogTitleInput.value.trim();
      const content = blogContentInput.value.trim();
      
      if (!title || !content) {
        return alert("Title and Content required.");
      }

      if (!blogsCollection) {
        return alert("Blog system is still initializing. Please wait a moment.");
      }

      blogSubmitBtn.disabled = true;
      const originalText = blogSubmitBtn.textContent;
      blogSubmitBtn.textContent = editingBlogId ? "Updating..." : "Publishing...";

      try {
        if (editingBlogId) {
          await blogsCollection.update(editingBlogId, {
            title: title,
            content: content
          });
          editingBlogId = null;
        } else {
          await blogsCollection.create({ 
            title: title, 
            content: content 
          });
        }
        
        blogTitleInput.value = "";
        blogContentInput.value = "";
        
        // Reset form UI for next use
        const formTitle = document.querySelector("#view-blog-admin h2");
        if (formTitle) formTitle.textContent = "Create New Blog Post";
        blogSubmitBtn.textContent = "Publish Blog Post";

        // Switch view first to give immediate feedback
        switchView("timeline");
      } catch (err) {
        console.error("Blog publish error:", err);
        alert("Failed to publish blog post. Please check your connection and try again.");
      } finally {
        blogSubmitBtn.disabled = false;
        blogSubmitBtn.textContent = originalText;
      }
    };
  }

  if (blogCancelBtn) {
    blogCancelBtn.onclick = () => switchView("timeline");
  }
}



function renderPreferencesView() {
  // Re-fills the select values if they changed elsewhere (unlikely but good for consistency)
  const langSelect = document.getElementById("pref-lang-select");
  const uiSelect = document.getElementById("pref-ui-select");
  const darkCheck = document.getElementById("pref-dark-checkbox");
  if (langSelect) langSelect.value = currentLanguage;
  if (uiSelect) uiSelect.value = uiMode;
  if (darkCheck) darkCheck.checked = darkMode;
}

function attachPreferenceHandlers() {
  const saveBtn = document.getElementById("pref-save-btn");
  if (!saveBtn) return;

  saveBtn.addEventListener("click", () => {
    const lang = document.getElementById("pref-lang-select").value;
    const ui = document.getElementById("pref-ui-select").value;
    const isDark = document.getElementById("pref-dark-checkbox").checked;

    currentLanguage = lang;
    uiMode = ui;
    darkMode = isDark;

    localStorage.setItem('twitter_lang', lang);
    localStorage.setItem('twitter_ui_mode', ui);
    localStorage.setItem('twitter_dark_mode', darkMode);

    applyUIMode();
    updateHeaderDisplay();
    updateView();
    alert(currentLanguage === 'es' ? 'Preferencias guardadas' : 'Preferences saved');
  });
}

function attachDetailReplyHandlers() {
  const textarea = document.getElementById("detail-reply-textarea");
  const charCount = document.getElementById("detail-char-count");
  const submitBtn = document.getElementById("detail-reply-submit");
  const imageInput = document.getElementById("detail-reply-image-input");
  const selectedImageName = document.getElementById("detail-selected-image-name");

  if (!textarea) return;

  let selectedFile = null;
  let isSubmitting = false;

  function updateStateFromInput() {
    const text = (textarea.value || "").trim();
    const remaining = MAX_TWEET_LENGTH - text.length;
    charCount.textContent = remaining;
    charCount.classList.toggle("over", remaining < 0);

    const canSubmit = !isSubmitting && text.length > 0 && remaining >= 0;
    submitBtn.disabled = !canSubmit;
  }

  textarea.addEventListener("input", updateStateFromInput);

  imageInput.addEventListener("change", () => {
    const file = imageInput.files && imageInput.files[0];
    if (file && file.size > MAX_FILE_SIZE) {
      alert("File is too large. Max size is 25MB.");
      imageInput.value = "";
      return;
    }
    selectedFile = file || null;
    selectedImageName.textContent = selectedFile ? selectedFile.name : "";
  });

  submitBtn.addEventListener("click", async () => {
    if (submitBtn.disabled || isSubmitting) return;

    const text = (textarea.value || "").trim();
    if (!text || text.length > MAX_TWEET_LENGTH) return;
    if (!viewingTweetId) return;

    isSubmitting = true;
    submitBtn.disabled = true;
    const originalText = submitBtn.textContent;
    submitBtn.textContent = "sending...";

    let mediaUrl = null;
    let mediaType = 'image';

    try {
      if (selectedFile) {
        if (selectedFile.type.startsWith('video/')) mediaType = 'video';
        else if (selectedFile.type.startsWith('audio/')) mediaType = 'audio';
        else mediaType = 'image';

        mediaUrl = await window.websim.upload(selectedFile);
      }

      const newReply = await tweetsCollection.create({
        text,
        mediaUrl,
        mediaType,
        parent_id: viewingTweetId
      });

      // Notify original tweet owner
      const parentTweet = tweetsState.find(t => t.id === viewingTweetId);
      if (parentTweet && parentTweet.username !== currentUser.username) {
        await notificationsCollection.create({
          type: 'reply',
          from_username: currentUser.username,
          target_username: parentTweet.username,
          tweet_id: parentTweet.id,
          action_tweet_id: newReply.id
        });
      }

      // Clear
      textarea.value = "";
      selectedFile = null;
      imageInput.value = "";
      selectedImageName.textContent = "";
    } catch (err) {
      console.error("Error creating reply:", err);
      alert("Failed to post reply.");
    } finally {
      isSubmitting = false;
      submitBtn.textContent = originalText;
      updateStateFromInput();
    }
  });
}

function getVerification(username) {
  if (!username) return null;
  const v = verifiedState.find(v => (v.target_username || "").toLowerCase() === username.toLowerCase());
  return v || null;
}

function isVerified(username) {
  return !!getVerification(username);
}

function getProfileData(username) {
  // Case-insensitive lookup to be safe
  const profile = profilesState[username] || 
                  Object.values(profilesState).find(p => p.username && p.username.toLowerCase() === username.toLowerCase());
  
  return {
    nickname: (profile && profile.nickname) || username,
    avatar: (profile && profile.avatarUrl) ? profile.avatarUrl : `https://images.websim.com/avatar/${encodeURIComponent(username)}`,
    verified: getVerification(username)
  };
}

function generateBlogListHtml() {
  if (blogsState.length === 0) {
    return `<div style="font-size:11px; color:#888; text-align:center; padding:10px;">No blog posts yet.</div>`;
  }

  const sortedBlogs = [...blogsState].sort((a, b) => 
    new Date(b.created_at) - new Date(a.created_at)
  );

  return sortedBlogs.map(blog => {
    const author = blog.username;
    const { nickname, avatar } = getProfileData(author);
    const date = dayjs(blog.created_at).format('MMM D');
    const preview = (blog.content || "").replace(/<[^>]*>/g, '').substring(0, 30);
    
    return `
      <div class="blog-sidebar-item">
        <a class="blog-sidebar-title" onclick="window.switchToBlog('${blog.id}')">${escapeHtml(blog.title)}</a>
        <div class="blog-sidebar-preview">${escapeHtml(preview)}${blog.content.length > 30 ? '...' : ''}</div>
        <div class="blog-sidebar-meta">
          <div class="blog-meta-avatar" style="background-image:url('${avatar}')"></div>
          <span>${t('by')} ${escapeHtml(nickname)} ${t('on')} ${date}</span>
        </div>
      </div>
    `;
  }).join("");
}

function renderSidebar() {
  const blogListEl = document.getElementById("blog-sidebar-list");
  if (blogListEl) {
    blogListEl.innerHTML = generateBlogListHtml();
  }
  
  const trendingListEl = document.getElementById("trending-sidebar-list");
  if (trendingListEl) trendingListEl.innerHTML = generateTrendingHashtagsHtml();
}

function generateTrendingHashtagsHtml() {
  const now = dayjs();
  const threshold = now.subtract(36, 'hours');
  
  const recentTweets = tweetsState.filter(t => t.created_at && dayjs(t.created_at).isAfter(threshold));
  const counts = {};
  
  recentTweets.forEach(t => {
    if (!t.text) return;
    const tags = t.text.match(/#([a-zA-Z0-9_]+)/g);
    if (tags) {
      const uniqueTagsInPost = new Set(tags.map(tag => tag.toLowerCase().replace('#', '')));
      uniqueTagsInPost.forEach(cleanTag => {
        counts[cleanTag] = (counts[cleanTag] || 0) + 1;
      });
    }
  });

  const sortedTags = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);

  if (sortedTags.length === 0) {
    return `<div style="font-size:11px; color:#888; text-align:center; padding:10px;">Nothing trending yet.</div>`;
  }

  return sortedTags.map(([tag, count]) => `
    <div class="trending-item" onclick="window.switchToHashtag('${escapeHtml(tag)}')">
      <div class="trending-name">#${escapeHtml(tag)}</div>
      <div class="trending-count">${count} post${count === 1 ? '' : 's'}</div>
    </div>
  `).join("");
}

function renderBlogList() {
  const listEl = document.getElementById("mobile-blog-container");
  if (!listEl) return;
  
  let html = "";
  // If admin is viewing the blog page on mobile, show the write button here
  if (currentUser.username === 'snowjelly' && !isGuestView) {
    html += `
      <div style="margin-bottom: 15px; border-bottom: 1px solid #c0d6e5; padding-bottom: 15px;">
        <button class="update-button" style="width: 100%; height: 36px; font-size: 13px;" onclick="switchView('blogAdmin')">
          + Write New Blog Post
        </button>
      </div>
    `;
  }
  
  html += generateBlogListHtml();
  listEl.innerHTML = html;
}

window.switchToBlog = (id) => {
  window.viewingBlogId = id;
  switchView("blogDetail");
};

function renderBlogDetail(id) {
  const container = document.getElementById("blog-detail-content");
  const blog = blogsState.find(b => b.id === id);
  if (!blog || !container) return;

  const author = blog.username;
  const { nickname, avatar } = getProfileData(author);
  const fullDate = dayjs(blog.created_at).format('MMMM D, YYYY [at] h:mm A');

  const comments = blogCommentsState
    .filter(c => c.blog_id === id)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

  const isAdmin = currentUser.username === 'snowjelly' && !isGuestView;

  container.innerHTML = `
    <div class="blog-post-header">
      <div style="display: flex; justify-content: space-between; align-items: flex-start;">
        <h1 class="blog-post-title">${escapeHtml(blog.title)}</h1>
        <div style="display: flex; gap: 5px;">
          ${isAdmin ? `
            <button class="admin-btn" style="background: ${blog.is_pinned ? '#ffcc00' : '#eee'};" onclick="window.togglePinBlogPost('${blog.id}')">
              ${blog.is_pinned ? t('unpinPost') : t('pinPost')}
            </button>
            <button class="admin-btn" onclick="window.editBlogPost('${blog.id}')">${t('editPost')}</button>
            <button class="admin-btn admin-btn-danger" onclick="window.deleteBlogPost('${blog.id}')">${t('deletePost')}</button>
          ` : ''}
        </div>
      </div>
      <div class="blog-post-author-line">
        <div class="tweet-avatar" style="width:24px; height:24px; background-image:url('${avatar}')"></div>
        <strong>${escapeHtml(nickname)}</strong>
        <span>${t('on')} ${fullDate}</span>
      </div>
    </div>
    <div class="blog-post-body">${blog.content}</div>
    
    <div class="blog-comments-section" style="margin-top:40px; border-top: 1px solid #ddd; padding-top: 20px;">
      <h3 style="font-size: 16px; color: #1c5380; margin-bottom: 15px;">${t('comments')} (${comments.length})</h3>
      
      <div class="update-box" style="margin-bottom: 20px; background: #f9f9f9; border: 1px solid #ddd;">
        <div class="update-header">
          <span>${t('leaveComment')}</span>
        </div>
        <div class="update-textarea-wrapper">
          <textarea id="blog-comment-textarea" class="update-textarea" placeholder="..." style="min-height: 60px;"></textarea>
        </div>
        <div class="update-footer">
          <button class="update-button" id="blog-comment-submit">${t('postComment')}</button>
        </div>
      </div>

      <ul class="timeline-list" id="blog-comments-list" style="border: 1px solid #c8d7e3;">
        ${comments.length === 0 ? `<li style="padding: 20px; text-align: center; color: #8899a6; font-style: italic; background: #fff;">${t('noCommentsYet')}</li>` : ''}
      </ul>
    </div>

    <div style="margin-top:40px; margin-bottom: 20px;">
      <button class="admin-btn" onclick="window.switchToHome()">← ${t('back')}</button>
    </div>
  `;

  // Render comments using the tweet style
  const listEl = document.getElementById("blog-comments-list");
  if (comments.length > 0) {
    // Sort global blog comments to determine numerical ID
    const globalCommentsSorted = [...blogCommentsState].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    listEl.innerHTML = comments.map(comment => {
      const author = comment.username;
      const { nickname, avatar } = getProfileData(author);
      const timeText = dayjs(comment.created_at).fromNow();
      const canDelete = author === currentUser.username || isAdmin;
      const numericalId = globalCommentsSorted.findIndex(c => c.id === comment.id) + 1;
      
      return `
        <li class="tweet">
          <div class="tweet-avatar clickable-user" onclick="switchToProfile('${escapeHtml(author)}')" style="background-image:url('${avatar}')"></div>
          <div class="tweet-body">
            <div class="tweet-header">
              <span class="tweet-username clickable-user" onclick="switchToProfile('${escapeHtml(author)}')">${escapeHtml(nickname)}</span>
              <span class="tweet-handle clickable-user" onclick="switchToProfile('${escapeHtml(author)}')">@${escapeHtml(author)}</span>
              <span class="tweet-time">${escapeHtml(timeText)}</span>
            </div>
            <div class="tweet-text">${linkify(escapeHtml(comment.text))}</div>
            <div class="tweet-footer">
              ${canDelete ? `<button type="button" class="tweet-delete-btn" onclick="window.deleteBlogComment('${comment.id}')">${t('delete')}</button>` : ''}
            </div>
          </div>
          <span class="tweet-id-badge">${numericalId}</span>
        </li>
      `;
    }).join("");
  }

  // Handle comment submission
  const commentBtn = document.getElementById("blog-comment-submit");
  const commentText = document.getElementById("blog-comment-textarea");
  
  window.editBlogPost = (blogId) => {
    const blog = blogsState.find(b => b.id === blogId);
    if (!blog) return;
    
    editingBlogId = blogId;
    document.getElementById("blog-title-input").value = blog.title;
    document.getElementById("blog-content-input").value = blog.content;
    
    const formTitle = document.querySelector("#view-blog-admin h2");
    const submitBtn = document.getElementById("blog-submit-btn");
    if (formTitle) formTitle.textContent = "Edit Blog Post";
    if (submitBtn) submitBtn.textContent = "Update Blog Post";
    
    switchView("blogAdmin");
  };

  window.deleteBlogPost = async (blogId) => {
    if (await showCustomConfirm(t('confirmDeleteBlog'))) {
      try {
        // Delete comments first
        const relatedComments = blogCommentsState.filter(c => c.blog_id === blogId);
        for (const c of relatedComments) {
          await blogCommentsCollection.delete(c.id);
        }
        await blogsCollection.delete(blogId);
        switchView("blogList");
      } catch (err) {
        alert("Failed to delete blog post.");
      }
    }
  };

  window.togglePinBlogPost = async (blogId) => {
    const blog = blogsState.find(b => b.id === blogId);
    if (!blog) return;

    try {
      // If we are pinning this post, we should unpin any others first (only one pinned allowed)
      if (!blog.is_pinned) {
        const otherPinned = blogsState.filter(b => b.is_pinned && b.id !== blogId);
        for (const other of otherPinned) {
          await blogsCollection.update(other.id, { is_pinned: false });
        }
      }

      await blogsCollection.update(blogId, { is_pinned: !blog.is_pinned });
    } catch (err) {
      console.error("Failed to toggle pin:", err);
      alert("Failed to update pin status.");
    }
  };

  window.deleteBlogComment = async (commentId) => {
    if (await showCustomConfirm(t('confirmDeleteComment'))) {
      try {
        await blogCommentsCollection.delete(commentId);
      } catch (err) {
        alert("Failed to delete comment.");
      }
    }
  };

  commentBtn.onclick = async () => {
    const text = commentText.value.trim();
    if (!text) return;
    
    commentBtn.disabled = true;
    commentBtn.textContent = "Posting...";
    
    try {
      await blogCommentsCollection.create({
        blog_id: id,
        text: text
      });
      commentText.value = "";
    } catch (err) {
      alert("Failed to post comment.");
    } finally {
      commentBtn.disabled = false;
      commentBtn.textContent = "Post Comment";
    }
  };
}

window.switchToHome = () => {
  switchView("timeline");
};

function renderTimeline(tweets) {
  const listEl = document.getElementById("timeline-list");
  if (!listEl) return;
  
  // Update Tab UI
  const tabs = document.querySelectorAll('.timeline-tab');
  tabs.forEach(tab => {
    tab.classList.toggle('active', tab.dataset.mode === timelineMode);
  });

  // Retweets don't show on the main public timeline
  let filtered = tweets.filter(t => !t.retweet_of);

  if (timelineMode === 'hot' || timelineMode === 'verified') {
    const twelveHoursAgo = dayjs().subtract(12, 'hours');
    filtered = filtered.filter(t => dayjs(t.created_at).isAfter(twelveHoursAgo));
    
    // Sort by likes
    const likesMap = {};
    likesState.forEach(l => {
      likesMap[l.tweet_id] = (likesMap[l.tweet_id] || 0) + 1;
    });

    filtered.sort((a, b) => {
      const countA = likesMap[a.id] || 0;
      const countB = likesMap[b.id] || 0;
      if (countB !== countA) return countB - countA;
      // Secondary sort: newest first
      return new Date(b.created_at) - new Date(a.created_at);
    });

    if (timelineMode === 'verified') {
      filtered = filtered.filter(t => isVerified(t.username));
    }
  } else {
    // Default: latest (newest first)
    filtered.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }

  if (filtered.length === 0) {
    let msg = t('nothingToSee');
    if (timelineMode === 'hot') msg = t('noHotPosts');
    if (timelineMode === 'verified') msg = t('noVerifiedPosts');
    listEl.innerHTML = `<li style="padding:40px; text-align:center; color:#8899a6; font-style:italic; background:#fff;">${msg}</li>`;
  } else {
    renderTweetList(filtered, listEl);
  }
}

function renderFollowingTimeline() {
  const listEl = document.getElementById("following-list");
  if (!listEl) return;

  if (isUnauthenticated || isGuestView) {
    listEl.innerHTML = `<div style="padding:40px; text-align:center; color:#666; font-style:italic;">Please sign in to see posts from people you follow.</div>`;
    return;
  }

  const followedUsernames = followsState
    .filter(f => f.follower === currentUser.username)
    .map(f => f.following);

  const followingTweets = tweetsState.filter(t => 
    followedUsernames.includes(t.username) && !t.retweet_of
  );

  if (followingTweets.length === 0) {
    listEl.innerHTML = `<div style="padding:40px; text-align:center; color:#8899a6; font-style:italic;">${t('noFollowingYet')}</div>`;
  } else {
    renderTweetList(followingTweets, listEl);
  }
}

function applyHighlighting(html, query) {
  if (!query) return html;
  // Escape query for regex and HTML
  const escapedQuery = escapeHtml(query).replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&');
  // Regex to match query outside of HTML tags to avoid breaking links/attributes
  const highlightRegex = new RegExp(`(${escapedQuery})(?![^<]*>)`, 'gi');
  return html.replace(highlightRegex, '<mark class="search-highlight">$1</mark>');
}

/**
 * Shows a custom confirmation modal
 * @param {string} message 
 * @returns {Promise<boolean>}
 */
function showCustomConfirm(message) {
  return new Promise((resolve) => {
    const modal = document.getElementById("confirm-modal");
    const msgEl = document.getElementById("confirm-modal-message");
    const yesBtn = document.getElementById("confirm-modal-yes");
    const noBtn = document.getElementById("confirm-modal-no");

    msgEl.textContent = message;
    modal.classList.add("active");

    const cleanup = (result) => {
      modal.classList.remove("active");
      yesBtn.removeEventListener("click", onYes);
      noBtn.removeEventListener("click", onNo);
      resolve(result);
    };

    const onYes = () => cleanup(true);
    const onNo = () => cleanup(false);

    yesBtn.addEventListener("click", onYes);
    noBtn.addEventListener("click", onNo);
  });
}

function getTweetHtml(tweet, globalSorted, highlightQuery = null) {
  const currentUsername = currentUser.username;
  const isVeryNew = tweet.created_at && (dayjs().diff(dayjs(tweet.created_at), 'second') < 8);
  const animationClass = isVeryNew ? 'new-tweet-anim' : '';

  let displayTweet = tweet;
  const isRetweet = !!tweet.retweet_of;
  let retweeter = null;

  let retweeterDisplayName = "";
  if (isRetweet) {
    retweeter = tweet.username;
    const original = tweetsState.find(t => t.id === tweet.retweet_of);
    displayTweet = original || { ...tweet, text: `[${t('nothingToSee')}]` };
    
    const retweeterProfile = profilesState[retweeter];
    retweeterDisplayName = (retweeterProfile && retweeterProfile.nickname) || retweeter;
  }

  const authorUsername = displayTweet.username || "unknown";
  const authorProfile = profilesState[authorUsername];
  
  const authorDisplayName = (authorProfile && authorProfile.nickname) || authorUsername;
  const authorAvatarUrl = (authorProfile && authorProfile.avatarUrl) || 
                     `https://images.websim.com/avatar/${encodeURIComponent(authorUsername)}`;
  const authorVerification = getVerification(authorUsername);
  let verifiedIcon = "";
  if (authorVerification) {
    const vName = escapeHtml(authorVerification.badge_name || (authorVerification.tier === 'super' ? 'Super Verified' : authorVerification.tier === 'regular' ? 'Verified' : 'Special Badge'));
    if (authorVerification.tier === 'super') {
      verifiedIcon = `<img src="superverified.png" class="verified-badge" style="width:16px; height:16px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
    } else if (authorVerification.tier === 'regular') {
      verifiedIcon = `<img src="verified.png" class="verified-badge" style="width:14px; height:14px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
    } else if (authorVerification.tier === 'custom' && authorVerification.badge_url) {
      verifiedIcon = `<img src="${authorVerification.badge_url}" class="verified-badge" style="width:14px; height:14px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
    }
  }

  const createdAt = tweet.created_at;
  const timeText = createdAt ? dayjs(createdAt).fromNow() : "";
  const textEscaped = escapeHtml(displayTweet.text || "");
  let textHtml = linkify(textEscaped);
  
  if (highlightQuery) {
    textHtml = applyHighlighting(textHtml, highlightQuery);
  }

  const mediaUrl = displayTweet.mediaUrl || displayTweet.imageUrl || null;
  const mediaType = displayTweet.mediaType || (displayTweet.imageUrl ? 'image' : null);
  
  let quoteHtml = "";
  if (displayTweet.quote_id) {
    const quoted = tweetsState.find(t => t.id === displayTweet.quote_id);
    if (quoted) {
      const qAuthor = quoted.username;
      const qProfile = getProfileData(qAuthor);
      const qMediaUrl = quoted.mediaUrl || quoted.imageUrl;
      const qMediaType = quoted.mediaType || (quoted.imageUrl ? 'image' : null);
      
      quoteHtml = `
        <div class="quote-box" onclick="window.switchToTweetDetail('${quoted.id}'); event.stopPropagation();">
          <div class="quote-header-mini">
            <div class="quote-avatar-mini" style="background-image:url('${qProfile.avatar}')"></div>
            <span class="quote-username-mini">${escapeHtml(qProfile.nickname)}</span>
            <span class="quote-handle-mini">@${escapeHtml(qAuthor)}</span>
          </div>
          <div class="quote-text-mini">${escapeHtml(quoted.text || "").substring(0, 140)}${quoted.text && quoted.text.length > 140 ? '...' : ''}</div>
          ${qMediaUrl ? `
            <div class="quote-media-preview" style="margin-top:5px; border-radius:4px; overflow:hidden; border:1px solid #eee; background:#000; display:flex; align-items:center; justify-content:center;">
              ${qMediaType === 'image' ? `
                <img src="${qMediaUrl}" style="width:100%; height:auto; display:block;" />
              ` : `
                <div style="color:#fff; font-size:10px; font-weight:bold; padding: 10px;">[${qMediaType}]</div>
              `}
            </div>
          ` : ''}
        </div>
      `;
    }
  }

  let replyIndicatorHtml = "";
  if (displayTweet.parent_id) {
    const parentTweet = tweetsState.find(t => t.id === displayTweet.parent_id);
    const parentAuthor = parentTweet ? parentTweet.username : "someone";
    replyIndicatorHtml = `
      <div class="retweet-indicator" style="margin-bottom: 2px;">
        ${t('replyingTo')} <a href="#" onclick="switchToTweetDetail('${displayTweet.parent_id}'); return false;">@${escapeHtml(parentAuthor)}</a>
      </div>
    `;
  }

  const likesCount = likesState.filter(l => l.tweet_id === displayTweet.id).length;
  const retweetsCount = tweetsState.filter(t => t.retweet_of === displayTweet.id).length;
  const repliesCount = tweetsState.filter(t => t.parent_id === displayTweet.id).length;
  const isLiked = likesState.some(l => l.tweet_id === displayTweet.id && l.username === currentUsername);
  const isBookmarked = bookmarksState.some(b => b.tweet_id === displayTweet.id && b.username === currentUsername);
  const isAdmin = currentUsername === 'snowjelly' && !isGuestView;
  
  const numericalId = globalSorted.findIndex(t => t.id === tweet.id) + 1;
  const isSelected = adminSelectedTweetIds.has(tweet.id);

  return `
    <li class="tweet ${animationClass} ${isAdminBulkMode ? 'bulk-mode-active' : ''}" data-id="${tweet.id}" data-original-id="${displayTweet.id}" style="cursor: pointer;">
      ${isAdminBulkMode ? `
        <div class="admin-bulk-checkbox-container">
          <input type="checkbox" class="admin-bulk-checkbox" ${isSelected ? 'checked' : ''} />
        </div>
      ` : ''}
      <div class="tweet-avatar clickable-user" onclick="switchToProfile('${escapeHtml(authorUsername)}')" style="background-image:url('${authorAvatarUrl}')"></div>
      <div class="tweet-body">
        <div class="tweet-header">
          <span class="tweet-username clickable-user" onclick="switchToProfile('${escapeHtml(authorUsername)}')" style="display:inline-flex; align-items:center;">${escapeHtml(authorDisplayName)}${verifiedIcon}</span>
          <span class="tweet-handle clickable-user" onclick="switchToProfile('${escapeHtml(authorUsername)}')">@${escapeHtml(authorUsername)}</span>
          ${isRetweet ? `<span class="retweet-indicator">- Retweeted by ${escapeHtml(retweeterDisplayName)}</span>` : ""}
          <span class="tweet-time">${escapeHtml(timeText)}</span>
        </div>
        ${replyIndicatorHtml}
        <div class="tweet-text">${textHtml}</div>
        ${quoteHtml}
        ${mediaUrl ? `
          <div class="tweet-image-wrapper">
            ${mediaType === 'image' ? `
              <img src="${mediaUrl}" class="tweet-image" alt="Tweet media" onclick="window.openLightbox('${mediaUrl}')" />
            ` : `
              <div class="custom-player ${mediaType}-player">
                ${mediaType === 'video' ? `
                  <div class="video-overlay"><div class="big-initial-play"></div></div>
                  <video src="${mediaUrl}" class="tweet-video" playsinline></video>
                  <div class="player-controls">
                    <button type="button" class="play-btn">play</button>
                    <div class="scrubber-container">
                      <div class="scrubber-fill"></div>
                      <div class="scrubber-thumb"></div>
                    </div>
                    <span class="player-time">0:00</span>
                    <div class="volume-container">
                      <input type="range" class="volume-slider" min="0" max="1" step="0.05" value="1">
                    </div>
                  </div>
                ` : `
                  <div class="player-label">[audio file]</div>
                  <audio src="${mediaUrl}" class="tweet-audio"></audio>
                  <div class="player-controls">
                    <button type="button" class="play-btn">play</button>
                    <div class="scrubber-container">
                      <div class="scrubber-fill"></div>
                      <div class="scrubber-thumb"></div>
                    </div>
                    <span class="player-time">0:00</span>
                    <div class="volume-container">
                      <input type="range" class="volume-slider" min="0" max="1" step="0.05" value="1">
                    </div>
                  </div>
                `}
              </div>
            `}
          </div>
        ` : ""}
        <div class="tweet-footer">
          <button type="button" class="tweet-reply-btn">${t('reply')} (${repliesCount})</button>
          <button type="button" class="tweet-like-btn ${isLiked && !isGuestView ? 'active' : ''}">${t('like')} (${likesCount})</button>
          <button type="button" class="tweet-retweet-btn">${t('retweet')} (${retweetsCount})</button>
          <button type="button" class="tweet-bookmark-btn ${isBookmarked ? 'active' : ''}">${t('bookmark')}</button>
          ${(!isGuestView && (tweet.username === currentUsername || isAdmin)) ? `<button type="button" class="tweet-delete-btn">${t('delete')}</button>` : ""}
          ${(isAdmin && isAdminMode) ? `<button type="button" class="admin-btn" style="margin-left:auto" onclick="adminSelectTweet('${tweet.id}')">Admin Edit</button>` : ""}
        </div>
      </div>
      <span class="tweet-id-badge">${numericalId}</span>
    </li>
  `;
}

function attachTweetListeners(container) {
  const currentUsername = currentUser.username;
  const isAdmin = currentUsername === 'snowjelly' && !isGuestView;

  // Deletion listeners removed to preserve all database entries per user request

  container.querySelectorAll(".tweet-like-btn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const tweetId = e.target.closest(".tweet").getAttribute("data-original-id");
      const existing = likesState.find(l => l.tweet_id === tweetId && l.username === currentUsername);
      if (existing) {
        await likesCollection.delete(existing.id);
      } else {
        await likesCollection.create({ tweet_id: tweetId });
        const targetTweet = tweetsState.find(t => t.id === tweetId);
        if (targetTweet && targetTweet.username !== currentUsername) {
          await notificationsCollection.create({
            type: 'like',
            from_username: currentUsername,
            target_username: targetTweet.username,
            tweet_id: tweetId
          });
        }
      }
    });
  });

  container.querySelectorAll(".tweet-retweet-btn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const tweetId = e.target.closest(".tweet").getAttribute("data-original-id");
      
      const choice = await window.showRetweetChoice(tweetId);
      if (choice === 'cancel') return;

      if (choice === 'normal') {
        const alreadyRetweeted = tweetsState.some(t => t.retweet_of === tweetId && t.username === currentUsername);
        if (alreadyRetweeted) {
          alert("You already retweeted this!");
          return;
        }
        try {
          await tweetsCollection.create({ retweet_of: tweetId, text: "" });
          const targetTweet = tweetsState.find(t => t.id === tweetId);
          if (targetTweet && targetTweet.username !== currentUsername) {
            await notificationsCollection.create({
              type: 'retweet',
              from_username: currentUsername,
              target_username: targetTweet.username,
              tweet_id: tweetId
            });
          }
        } catch (err) { console.error(err); }
      } else if (choice === 'quote') {
        switchView('timeline');
        window.setQuoting(tweetId);
      }
    });
  });

  container.querySelectorAll(".tweet-bookmark-btn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (isUnauthenticated || isGuestView) {
        alert("Please log in to bookmark posts.");
        return;
      }
      const tweetId = e.target.closest(".tweet").getAttribute("data-original-id");
      const existing = bookmarksState.find(b => b.tweet_id === tweetId && b.username === currentUsername);
      if (existing) {
        await bookmarksCollection.delete(existing.id);
      } else {
        await bookmarksCollection.create({ tweet_id: tweetId });
      }
    });
  });

  container.querySelectorAll(".tweet-reply-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const tweetId = e.target.closest(".tweet").getAttribute("data-original-id");
      window.switchToTweetDetail(tweetId, true);
    });
  });

  container.querySelectorAll(".tweet-delete-btn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const tweetId = e.target.closest(".tweet").getAttribute("data-id");
      const confirmed = await showCustomConfirm(t('confirmDeleteTweet'));
      if (confirmed) {
        try {
          await tweetsCollection.delete(tweetId);
        } catch (err) {
          console.error("Delete failed:", err);
        }
      }
    });
  });

  if (isAdminBulkMode) {
    container.querySelectorAll(".admin-bulk-checkbox").forEach(cb => {
      cb.addEventListener("change", (e) => {
        const id = cb.closest(".tweet").getAttribute("data-id");
        if (cb.checked) adminSelectedTweetIds.add(id);
        else adminSelectedTweetIds.delete(id);
        document.getElementById("admin-bulk-count").textContent = adminSelectedTweetIds.size;
      });
    });
  }

  // Custom Media Player Logic
  container.querySelectorAll(".custom-player").forEach(player => {
    const media = player.querySelector("video, audio");
    const playBtn = player.querySelector(".play-btn");
    const scrubberContainer = player.querySelector(".scrubber-container");
    const scrubberFill = player.querySelector(".scrubber-fill");
    const timeDisplay = player.querySelector(".player-time");
    const volumeSlider = player.querySelector(".volume-slider");

    const formatTime = (seconds) => {
      if (isNaN(seconds)) return "0:00";
      const mins = Math.floor(seconds / 60);
      const secs = Math.floor(seconds % 60);
      return `${mins}:${secs.toString().padStart(2, '0')}`;
    };

    const togglePlay = async () => {
      try {
        if (media.paused) {
          const playPromise = media.play();
          if (playPromise !== undefined) {
            await playPromise;
          }
          playBtn.classList.add("playing");
          player.classList.add("is-playing");
        } else {
          media.pause();
          playBtn.classList.remove("playing");
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.warn("Playback interaction handled:", err);
        }
      }
    };

    playBtn.onclick = (e) => {
      e.stopPropagation();
      togglePlay();
    };

    const overlay = player.querySelector(".video-overlay");
    if (overlay) {
      overlay.onclick = (e) => {
        e.stopPropagation();
        togglePlay();
      };
    }

    const scrubberThumb = player.querySelector(".scrubber-thumb");

    let isDragging = false;
    let wasPlayingBeforeDrag = false;

    const updateScrubberFromEvent = (e) => {
      const rect = scrubberContainer.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      let x = clientX - rect.left;
      x = Math.max(0, Math.min(x, rect.width));
      const pct = x / rect.width;
      if (media.duration) {
        media.currentTime = pct * media.duration;
      }
    };

    media.ontimeupdate = () => {
      if (media.duration) {
        const pct = (media.currentTime / media.duration) * 100;
        scrubberFill.style.width = `${pct}%`;
        if (scrubberThumb) {
          scrubberThumb.style.left = `${pct}%`;
        }
      }
      timeDisplay.textContent = formatTime(media.currentTime);
    };

    const startDrag = (e) => {
      e.stopPropagation();
      isDragging = true;
      wasPlayingBeforeDrag = !media.paused;
      if (wasPlayingBeforeDrag) {
        media.pause();
        playBtn.classList.remove("playing");
      }
      updateScrubberFromEvent(e);
      
      window.addEventListener('mousemove', drag);
      window.addEventListener('mouseup', endDrag);
      window.addEventListener('touchmove', drag);
      window.addEventListener('touchend', endDrag);
    };

    const drag = (e) => {
      if (!isDragging) return;
      updateScrubberFromEvent(e);
    };

    const endDrag = async (e) => {
      if (!isDragging) return;
      isDragging = false;
      
      if (wasPlayingBeforeDrag) {
        try {
          const playPromise = media.play();
          if (playPromise !== undefined) {
            await playPromise;
          }
          playBtn.classList.add("playing");
        } catch (err) {
          if (err.name !== 'AbortError') console.warn("Scrub play handled:", err);
        }
      }
      
      window.removeEventListener('mousemove', drag);
      window.removeEventListener('mouseup', endDrag);
      window.removeEventListener('touchmove', drag);
      window.removeEventListener('touchend', endDrag);
    };

    scrubberContainer.addEventListener('mousedown', startDrag);
    scrubberContainer.addEventListener('touchstart', startDrag, { passive: false });

    const updateVolumeBg = () => {
      const val = volumeSlider.value;
      const pct = val * 100;
      volumeSlider.style.background = `linear-gradient(to right, #3b88c3 ${pct}%, #d0e2f2 ${pct}%)`;
    };
    updateVolumeBg();

    volumeSlider.oninput = (e) => {
      e.stopPropagation();
      media.volume = e.target.value;
      updateVolumeBg();
    };

    volumeSlider.onclick = (e) => e.stopPropagation();
    volumeSlider.onmousedown = (e) => e.stopPropagation();

    // Reset UI on end
    media.onended = () => {
      playBtn.classList.remove("playing");
      player.classList.remove("is-playing");
      scrubberFill.style.width = "0%";
    };
  });

  // Click handler to view replies
  container.querySelectorAll(".tweet").forEach((tweetEl) => {
    tweetEl.addEventListener("click", (e) => {
      if (e.target.closest('button, a, .clickable-user, .custom-player')) return;
      const isDetailClick = e.target.classList.contains('tweet') || 
                            e.target.classList.contains('tweet-body') || 
                            e.target.closest('.tweet-text');
      if (isDetailClick) {
        const id = tweetEl.getAttribute("data-original-id");
        window.switchToTweetDetail(id, false);
      }
    });
  });
}

function renderTweetList(tweets, container, highlightQuery = null) {
  const globalSorted = [...tweetsState].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const filtered = tweets.filter(t => t.retweet_of ? tweetsState.some(orig => orig.id === t.retweet_of) : true);
  
  let html = filtered.map(t => getTweetHtml(t, globalSorted, highlightQuery)).join("");
  
  if (isFetchingMore) {
    html += `<li style="padding: 20px; text-align: center; color: #8899a6; font-style: italic; background: #fff; border-top: 1px solid #c8d7e3;">Loading older tweets...</li>`;
  } else if (!hasMoreTweets && filtered.length > 0 && (timelineMode === 'latest' || document.getElementById("view-user-profile").classList.contains("active"))) {
    html += `<li style="padding: 20px; text-align: center; color: #8899a6; font-size: 11px; background: #fff; border-top: 1px solid #c8d7e3;">You've reached the beginning of time.</li>`;
  }

  container.innerHTML = html;
  attachTweetListeners(container);
}

function renderThreadRecursive(tweetId, allTweets, globalSorted, depth = 0) {
  const tweet = allTweets.find(t => t.id === tweetId);
  if (!tweet) return "";
  
  const tweetHtml = getTweetHtml(tweet, globalSorted);
  const replies = allTweets.filter(t => t.parent_id === tweetId)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    
  let repliesHtml = "";
  if (replies.length > 0) {
    repliesHtml = `<div class="reply-nest">
      ${replies.map(r => renderThreadRecursive(r.id, allTweets, globalSorted, depth + 1)).join("")}
    </div>`;
  }
  
  return `<div class="thread-node">${tweetHtml}${repliesHtml}</div>`;
}

function findConversationRootId(tweetId, allTweets) {
  const tweet = allTweets.find(t => t.id === tweetId);
  if (tweet && tweet.parent_id) {
    return findConversationRootId(tweet.parent_id, allTweets);
  }
  return tweetId;
}

function renderSearchResults() {
  const listEl = document.getElementById("search-results-list");
  const titleEl = document.getElementById("search-title");
  const tabTweets = document.getElementById("search-tab-tweets");
  const tabUsers = document.getElementById("search-tab-users");
  const modeToggle = document.getElementById("search-mode-toggle");
  const modeNormal = document.getElementById("search-mode-normal");
  const modeExact = document.getElementById("search-mode-exact");
  const modeAll = document.getElementById("search-mode-all");
  
  if (!listEl) return;

  const { query, type, matchMode } = searchParams;
  const highlightQuery = (matchMode === "all") ? null : query;
  
  if (type === "users" && matchMode === "all") {
    // We will update this text later once we have the count
    titleEl.textContent = "All Users Directory";
  } else {
    titleEl.textContent = query ? `Results for "${query}"` : "Search Twitter";
  }

  // Mobile search input
  if (window.innerWidth <= 640) {
    let mobileInputContainer = document.querySelector(".search-page-input-container");
    if (!mobileInputContainer) {
      mobileInputContainer = document.createElement("div");
      mobileInputContainer.className = "search-page-input-container";
      mobileInputContainer.innerHTML = `
        <input type="text" class="search-page-input" placeholder="Search Twitter..." />
        <button class="update-button">Search</button>
      `;
      titleEl.parentElement.after(mobileInputContainer);
      
      const input = mobileInputContainer.querySelector("input");
      const btn = mobileInputContainer.querySelector("button");
      
      const performSearch = () => {
        const val = input.value.trim();
        if (val) window.switchToSearch(val, searchParams.type);
      };

      input.addEventListener("keypress", (e) => { if (e.key === "Enter") performSearch(); });
      btn.addEventListener("click", performSearch);
    }
    const inputField = mobileInputContainer.querySelector("input");
    if (inputField && query && inputField.value !== query) inputField.value = query;
  }
  
  tabTweets.classList.toggle("active", type === "tweets");
  tabUsers.classList.toggle("active", type === "users");
  modeToggle.style.display = (type === "users") ? "block" : "none";
  modeNormal.classList.toggle("active", matchMode === "normal");
  modeExact.classList.toggle("active", matchMode === "exact");
  modeAll.classList.toggle("active", matchMode === "all");

  if (!query && matchMode !== "all") {
    listEl.innerHTML = `<div class="search-no-results" style="font-size: 16px; margin-top: 40px; font-style: normal; color: #3b88c3; font-weight: bold;">Search to get started!</div>`;
    return;
  }

  if (type === "tweets") {
    let results = tweetsState;
    
    const beforeMatch = query.match(/before:(\d{1,2}-\d{1,2}-\d{4})/i);
    const afterMatch = query.match(/after:(\d{1,2}-\d{1,2}-\d{4})/i);
    const duringMatch = query.match(/during:(\d{1,2}-\d{1,2}-\d{4})/i);

    const parseDateStr = (dStr) => {
      const parts = dStr.split('-');
      // Convert MM-DD-YYYY to YYYY-MM-DD for native parsing
      return dayjs(`${parts[2]}-${parts[0].padStart(2, '0')}-${parts[1].padStart(2, '0')}`);
    };

    if (beforeMatch) {
      const d = parseDateStr(beforeMatch[1]);
      if (d.isValid()) results = results.filter(t => dayjs(t.created_at).isBefore(d.startOf('day')));
    }
    if (afterMatch) {
      const d = parseDateStr(afterMatch[1]);
      if (d.isValid()) results = results.filter(t => dayjs(t.created_at).isAfter(d.endOf('day')));
    }
    if (duringMatch) {
      const d = parseDateStr(duringMatch[1]);
      if (d.isValid()) results = results.filter(t => dayjs(t.created_at).isSame(d, 'day'));
    }

    const cleanQuery = query
      .replace(/before:\d{1,2}-\d{1,2}-\d{4}/gi, '')
      .replace(/after:\d{1,2}-\d{1,2}-\d{4}/gi, '')
      .replace(/during:\d{1,2}-\d{1,2}-\d{4}/gi, '')
      .trim();

    if (cleanQuery) {
      results = results.filter(t => 
        t.text && t.text.toLowerCase().includes(cleanQuery.toLowerCase())
      );
    }

    if (results.length === 0) {
      listEl.innerHTML = `<div class="search-no-results">No tweets found matching "${escapeHtml(query)}"</div>`;
    } else {
      renderTweetList(results, listEl, (matchMode === "all") ? null : (cleanQuery || query));
    }
  } else {
    // Search for users (Websim users + signed up users)
    // 1. Get all unique users from current peers, profilesState and tweetsState
    const allUsernames = new Set([
      ...Object.keys(profilesState),
      ...tweetsState.map(t => t.username),
      ...Object.values(room.peers).map(p => p.username)
    ]);

    const results = Array.from(allUsernames)
      .map(uname => {
        const prof = profilesState[uname];
        const hasSignedUp = !!prof;
        return {
          username: uname,
          nickname: (prof && prof.nickname) || uname,
          avatarUrl: (prof && prof.avatarUrl) || `https://images.websim.com/avatar/${encodeURIComponent(uname)}`,
          hasSignedUp
        };
      })
      .filter(u => {
        if (matchMode === "all") return true;
        if (matchMode === "exact") {
          return u.username.toLowerCase() === query.toLowerCase();
        } else {
          return u.username.toLowerCase().includes(query.toLowerCase()) || 
                 u.nickname.toLowerCase().includes(query.toLowerCase());
        }
      })
      .sort((a, b) => {
        // Priority: Super Verified > Regular Verified > Unverified
        const score = (uname) => {
          const v = getVerification(uname);
          if (v === 'super') return 2;
          if (v === 'regular') return 1;
          return 0;
        };
        const scoreA = score(a.username);
        const scoreB = score(b.username);
        if (scoreA !== scoreB) return scoreB - scoreA;
        
        // Signed up users first
        if (a.hasSignedUp !== b.hasSignedUp) return b.hasSignedUp - a.hasSignedUp;
        return a.username.localeCompare(b.username);
      });

    if (results.length === 0) {
      listEl.innerHTML = `<div class="search-no-results">No users found matching "${escapeHtml(query)}"</div>`;
    } else {
      if (type === "users" && matchMode === "all") {
        titleEl.textContent = `${t('allUsersDirectory')} (${results.length} total)`;
      }
      listEl.innerHTML = results.map(user => {
        const bio = profilesState[user.username]?.bio || "";
        const userVerification = getVerification(user.username);
        let verifiedIcon = "";
        if (userVerification) {
          const vName = escapeHtml(userVerification.badge_name || (userVerification.tier === 'super' ? 'Super Verified' : userVerification.tier === 'regular' ? 'Verified' : 'Special Badge'));
          if (userVerification.tier === 'super') {
            verifiedIcon = `<img src="superverified.png" style="width:16px; height:16px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
          } else if (userVerification.tier === 'regular') {
            verifiedIcon = `<img src="verified.png" style="width:14px; height:14px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
          } else if (userVerification.tier === 'custom' && userVerification.badge_url) {
            verifiedIcon = `<img src="${userVerification.badge_url}" style="width:14px; height:14px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
          }
        }
        
        const displayNameHtml = applyHighlighting(escapeHtml(user.nickname), highlightQuery);
        const handleHtml = applyHighlighting(`@${escapeHtml(user.username)}`, highlightQuery);
        
        let bioHtml;
        let bioStyle = "color: #555; font-size: 11px; margin-top: 0; display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden;";
        
        if (!bio) {
          bioHtml = "No bio - click to view profile";
          bioStyle += " color: #8899a6; font-style: italic;";
        } else {
          bioHtml = applyHighlighting(escapeHtml(bio), highlightQuery);
        }
        
        return `
        <li class="tweet clickable-user" onclick="switchToProfile('${escapeHtml(user.username)}')" style="padding: 6px 8px;">
          <div class="tweet-avatar" style="background-image:url('${user.avatarUrl}'); width: 32px; height: 32px;"></div>
          <div class="tweet-body">
            <div class="tweet-header" style="margin-bottom: 0;">
              <span class="tweet-username" style="display:inline-flex; align-items:center;">${displayNameHtml}${verifiedIcon}</span>
              <span class="tweet-handle">${handleHtml}</span>
              ${!user.hasSignedUp ? `<span class="retweet-indicator" style="color:#d40d12; font-size: 10px; margin-left:5px;">${t('notSignedUpLabel')}</span>` : ""}
            </div>
            <div class="tweet-text" style="${bioStyle}">${bioHtml}</div>
          </div>
        </li>
      `}).join("");
    }
  }
}

function renderTrendingListPage() {
  const listEl = document.getElementById("trending-list-expanded");
  const headerEl = document.querySelector("#view-trending-list .timeline-header");
  if (!listEl) return;
  if (headerEl) headerEl.textContent = t('trendingHashtags');

  const tagsMap = {};
  tweetsState.forEach(t => {
    if (!t.text) return;
    const tags = t.text.match(/#([a-zA-Z0-9_]+)/g);
    if (tags) {
      const uniqueTagsInPost = new Set(tags.map(tag => tag.toLowerCase().replace('#', '')));
      uniqueTagsInPost.forEach(name => {
        if (!tagsMap[name]) {
          tagsMap[name] = { count: 1, lastTweet: t };
        } else {
          tagsMap[name].count++;
          if (dayjs(t.created_at).isAfter(dayjs(tagsMap[name].lastTweet.created_at))) {
            tagsMap[name].lastTweet = t;
          }
        }
      });
    }
  });

  const sorted = Object.entries(tagsMap)
    .sort((a, b) => b[1].count - a[1].count);

  if (sorted.length === 0) {
    listEl.innerHTML = `<li style="padding:40px; text-align:center; color:#8899a6; font-style:italic; background:#fff;">${t('noHashtagsYet')}</li>`;
    return;
  }

  listEl.innerHTML = sorted.map(([name, data]) => {
    const lastTweet = data.lastTweet;
    const { nickname, avatar } = getProfileData(lastTweet.username);
    const timeText = dayjs(lastTweet.created_at).fromNow();
    const vRecord = getVerification(lastTweet.username);
    let vIcon = "";
    if (vRecord) {
      const vName = escapeHtml(vRecord.badge_name || (vRecord.tier === 'super' ? 'Super Verified' : vRecord.tier === 'regular' ? 'Verified' : 'Special Badge'));
      if (vRecord.tier === 'super') {
        vIcon = `<img src="superverified.png" class="verified-badge" style="width:14px; height:14px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
      } else if (vRecord.tier === 'regular') {
        vIcon = `<img src="verified.png" class="verified-badge" style="width:12px; height:12px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
      } else if (vRecord.tier === 'custom' && vRecord.badge_url) {
        vIcon = `<img src="${vRecord.badge_url}" class="verified-badge" style="width:12px; height:12px; margin-left:2px; vertical-align:middle;" title="${vName}" />`;
      }
    }
    
    return `
      <li class="tweet" style="padding: 12px; flex-direction: column; gap: 10px; border-bottom: 2px solid #b0c7d9;">
        <div style="display: flex; justify-content: space-between; align-items: center; width: 100%;">
          <div class="trending-name" style="font-size: 18px; color: #3b88c3; font-weight: bold; cursor: pointer;" onclick="window.switchToHashtag('${escapeHtml(name)}')">#${escapeHtml(name)}</div>
          <div class="trending-count" style="font-size: 12px; color: #8899a6; font-weight: bold; background: #fff; padding: 2px 8px; border-radius: 10px; border: 1px solid #c8d7e3;">${data.count} ${t('totalPosts')}</div>
        </div>
        <div style="background: ${darkMode ? '#161b22' : '#f0f7fc'}; border: 1px solid ${darkMode ? '#30363d' : '#d0e2f2'}; border-radius: 4px; padding: 10px; display: flex; align-items: center; gap: 12px; box-shadow: inset 0 1px 3px rgba(0,0,0,0.05);">
          <div style="font-size: 10px; color: #8899a6; font-weight: 900; min-width: 70px; text-transform: uppercase;">${t('lastUsedBy')}</div>
          <div class="tweet-avatar clickable-user" onclick="switchToProfile('${escapeHtml(lastTweet.username)}')" style="width: 36px; height: 36px; margin: 0; background-image:url('${avatar}'); border: 1px solid #ccc; box-shadow: 0 1px 2px rgba(0,0,0,0.1);"></div>
          <div style="display: flex; flex-direction: column; flex: 1; min-width: 0;">
            <div style="display: flex; align-items: center; gap: 4px; overflow: hidden; white-space: nowrap;">
              <span class="tweet-username clickable-user" style="font-size: 13px; text-overflow: ellipsis; overflow: hidden;" onclick="switchToProfile('${escapeHtml(lastTweet.username)}')">${escapeHtml(nickname)}${vIcon}</span>
              <span class="tweet-handle clickable-user" style="font-size: 11px; opacity: 0.7;" onclick="switchToProfile('${escapeHtml(lastTweet.username)}')">@${escapeHtml(lastTweet.username)}</span>
            </div>
            <div style="font-size: 10px; color: #8899a6; margin-top: 2px;">${escapeHtml(timeText)}</div>
          </div>
        </div>
      </li>
    `;
  }).join("");
}

async function renderBookmarksView() {
  const listEl = document.getElementById("bookmarks-list");
  if (!listEl) return;

  if (isUnauthenticated || isGuestView) {
    listEl.innerHTML = `<div style="padding:40px; text-align:center; color:#666;">Please sign in to view your bookmarks.</div>`;
    return;
  }

  const myBookmarkIds = bookmarksState
    .filter(b => b.username === currentUser.username)
    .map(b => b.tweet_id);

  // We need to find the tweets that correspond to these bookmarks
  const bookmarkedTweets = tweetsState.filter(t => myBookmarkIds.includes(t.id));

  if (bookmarkedTweets.length === 0) {
    listEl.innerHTML = `<li style="padding:40px; text-align:center; color:#8899a6; font-style:italic; background:#fff;">You haven't bookmarked any posts yet.</li>`;
  } else {
    // Show newest bookmarks first (by the order they were added ideally, but tweet date is common)
    bookmarkedTweets.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    renderTweetList(bookmarkedTweets, listEl);
  }
}

function renderHashtagPage(tag) {
  const listEl = document.getElementById("hashtag-list");
  const nameEl = document.getElementById("hashtag-name");
  const countEl = document.getElementById("hashtag-count");

  if (!listEl || !nameEl || !countEl) return;

  const targetTagLower = `#${tag.toLowerCase()}`;
  const results = tweetsState.filter(t => {
    if (!t.text) return false;
    const tags = t.text.match(/#([a-zA-Z0-9_]+)/g);
    if (!tags) return false;
    return tags.some(foundTag => foundTag.toLowerCase() === targetTagLower);
  });

  nameEl.textContent = `#${tag}`;
  countEl.textContent = `${results.length} post${results.length === 1 ? '' : 's'}`;

  if (results.length === 0) {
    listEl.innerHTML = `<div class="search-no-results">No posts found with #${escapeHtml(tag)}</div>`;
  } else {
    renderTweetList(results, listEl);
  }
}

function renderTweetDetail(tweetId) {
  const container = document.getElementById("tweet-detail-original");
  const replyList = document.getElementById("tweet-detail-replies");
  const replyBox = document.getElementById("detail-reply-box");
  const replyLabel = document.getElementById("detail-reply-label");
  const textarea = document.getElementById("detail-reply-textarea");

  if (!container || !replyList) return;

  const focusTweet = tweetsState.find(t => t.id === tweetId);
  if (!focusTweet) {
    container.innerHTML = `<div style="padding:20px; text-align:center; color:#666;">This tweet has been deleted.</div>`;
    if (replyBox) replyBox.style.display = "none";
    replyList.innerHTML = "";
    return;
  }

  // Find root to show the entire conversation
  const rootId = findConversationRootId(tweetId, tweetsState);
  const rootTweet = tweetsState.find(t => t.id === rootId);
  const globalSorted = [...tweetsState].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

  // Render the conversation root into the 'original' slot above the "Replies" header
  container.innerHTML = getTweetHtml(rootTweet, globalSorted);
  attachTweetListeners(container);
  
  // Render everything else (replies to the root) into the reply list hierarchically
  const topLevelReplies = tweetsState.filter(t => t.parent_id === rootId)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    
  replyList.innerHTML = topLevelReplies.map(r => renderThreadRecursive(r.id, tweetsState, globalSorted)).join("");
  attachTweetListeners(replyList);

  // Special UI for current focus tweet
  const focusEl = (rootId === tweetId) 
    ? container.querySelector(`.tweet`) 
    : replyList.querySelector(`[data-id="${tweetId}"]`);

  if (focusEl) {
    focusEl.style.backgroundColor = darkMode ? '#1d2a35' : '#fff9d6';
    // Small timeout to ensure rendering is complete before scrolling
    setTimeout(() => {
      focusEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 100);
  }

  // Show/Update reply box for the FOCUS tweet
  if (replyBox) {
    if (isUnauthenticated || isGuestView || !detailViewForceShowReply) {
      replyBox.style.display = "none";
    } else {
      replyBox.style.display = "block";
      const handle = focusTweet.username;
      replyLabel.textContent = `Reply to @${handle}`;
      if (textarea.dataset.lastParent !== tweetId) {
        textarea.value = "";
        textarea.dataset.lastParent = tweetId;
        textarea.dispatchEvent(new Event('input'));
      }
    }
  }
}

function renderMessagesView() {
  const convoListEl = document.getElementById("dm-convo-list");
  const scrollEl = document.getElementById("dm-messages-scroll");
  const chatHeader = document.getElementById("dm-chat-header");
  const inputArea = document.getElementById("dm-input-area");
  const textarea = document.getElementById("dm-input-textarea");
  const sendBtn = document.getElementById("dm-send-btn");

  if (!convoListEl) return;

  // 1. Group DMs into conversations
  const conversationsMap = {};
  dmsState.forEach(dm => {
    const partner = dm.username === currentUser.username ? dm.recipient : dm.username;
    if (!conversationsMap[partner]) {
      conversationsMap[partner] = { lastMessage: dm, count: 0 };
    }
    if (dayjs(dm.created_at).isAfter(dayjs(conversationsMap[partner].lastMessage.created_at))) {
      conversationsMap[partner].lastMessage = dm;
    }
  });

  // Ensure current viewing user is in the list even if no messages yet
  if (viewingDMUser && !conversationsMap[viewingDMUser]) {
    conversationsMap[viewingDMUser] = { lastMessage: { created_at: new Date().toISOString() }, count: 0, ghost: true };
  }

  const convoList = Object.keys(conversationsMap).sort((a, b) => 
    new Date(conversationsMap[b].lastMessage.created_at) - new Date(conversationsMap[a].lastMessage.created_at)
  );

  convoListEl.innerHTML = convoList.map(partner => {
    const { nickname, avatar } = getProfileData(partner);
    const isActive = partner === viewingDMUser;
    return `
      <li class="dm-convo-item ${isActive ? 'active' : ''}" onclick="window.selectDMConversation('${escapeHtml(partner)}')">
        <div class="tweet-avatar" style="width:24px; height:24px; margin:0; background-image:url('${avatar}')"></div>
        <span>${escapeHtml(nickname)}</span>
      </li>
    `;
  }).join("");

  // 2. Render Chat Area
  if (!viewingDMUser) {
    chatHeader.textContent = t('directMessages');
    scrollEl.innerHTML = `<div style="padding:40px; text-align:center; color:#8899a6; font-style:italic;">${t('noMessages')}</div>`;
    inputArea.style.display = "none";
  } else {
    const { nickname, avatar } = getProfileData(viewingDMUser);
    chatHeader.innerHTML = `
      <div class="tweet-avatar" style="width:24px; height:24px; margin:0; background-image:url('${avatar}')"></div>
      ${escapeHtml(nickname)} (@${escapeHtml(viewingDMUser)})
    `;
    inputArea.style.display = "flex";

    const messages = dmsState.filter(dm => 
      (dm.username === currentUser.username && dm.recipient === viewingDMUser) ||
      (dm.username === viewingDMUser && dm.recipient === currentUser.username)
    ).sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    if (messages.length === 0) {
      scrollEl.innerHTML = `<div style="padding:40px; text-align:center; color:#8899a6; font-style:italic;">Starting a new conversation...</div>`;
    } else {
      scrollEl.innerHTML = messages.map(msg => {
        const isSent = msg.username === currentUser.username;
        const authorName = isSent ? (currentProfile?.nickname || currentUser.username) : nickname;
        return `
          <div class="dm-message-row">
            <div class="dm-message-meta">
              ${escapeHtml(authorName)} · ${dayjs(msg.created_at).format('MMM D, h:mm A')}
            </div>
            <div class="dm-bubble ${isSent ? 'sent' : 'received'}">
              ${escapeHtml(msg.text)}
            </div>
          </div>
        `;
      }).join("");
      // Auto scroll to bottom
      setTimeout(() => { scrollEl.scrollTop = scrollEl.scrollHeight; }, 0);
    }

    // 3. One message limit check
    const doesPartnerFollowMe = followsState.some(f => f.follower === viewingDMUser && f.following === currentUser.username);
    const haveIReceivedAnyMessage = messages.some(m => m.username === viewingDMUser);
    const haveISentAnyMessage = messages.some(m => m.username === currentUser.username);
    
    // Logic: If they don't follow me AND I have sent a message AND they haven't replied yet, block me.
    const isLocked = !doesPartnerFollowMe && haveISentAnyMessage && !haveIReceivedAnyMessage;

    if (isLocked) {
      textarea.disabled = true;
      textarea.placeholder = t('dmLimitReached');
      sendBtn.disabled = true;
    } else {
      textarea.disabled = false;
      textarea.placeholder = t('typeMessage');
      sendBtn.disabled = false;
    }

    sendBtn.onclick = async () => {
      const text = textarea.value.trim();
      if (!text || isLocked) return;
      
      sendBtn.disabled = true;
      try {
        await dmsCollection.create({
          recipient: viewingDMUser,
          text: text
        });
        textarea.value = "";
        renderMessagesView();
      } catch (err) {
        alert("Failed to send message.");
      } finally {
        sendBtn.disabled = false;
      }
    };

    textarea.onkeypress = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendBtn.click();
      }
    };
  }
}

function renderNotificationsView() {
  const listEl = document.getElementById("notifications-list");
  if (!listEl) return;

  if (isUnauthenticated || isGuestView) {
    listEl.innerHTML = `<div style="padding:40px; text-align:center; color:#666;">Please sign in to view notifications.</div>`;
    return;
  }

  const myNotifs = notificationsState
    .filter(n => n.target_username === currentUser.username && n.from_username !== currentUser.username)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  if (myNotifs.length === 0) {
    listEl.innerHTML = `<div style="padding:40px; text-align:center; color:#8899a6; font-style:italic; background:#fff;">No notifications yet!</div>`;
    return;
  }

  listEl.innerHTML = myNotifs.map(notif => {
    const { nickname, avatar } = getProfileData(notif.from_username);
    const timeText = dayjs(notif.created_at).fromNow();
    let actionText = "";
    let linkHtml = "";

    if (notif.type === 'like') {
      actionText = t('likedYourPost');
      linkHtml = `<a href="#" onclick="window.switchToTweetDetail('${notif.tweet_id}'); return false;">${t('viewPost')}</a>`;
    } else if (notif.type === 'retweet') {
      actionText = t('retweetedYourPost');
      linkHtml = `<a href="#" onclick="window.switchToTweetDetail('${notif.tweet_id}'); return false;">${t('viewPost')}</a>`;
    } else if (notif.type === 'reply') {
      actionText = t('repliedToYourPost');
      linkHtml = `<a href="#" onclick="window.switchToTweetDetail('${notif.action_tweet_id || notif.tweet_id}'); return false;">${t('viewReply')}</a>`;
    } else if (notif.type === 'follow') {
      actionText = t('startedFollowing');
    }

    return `
      <li class="tweet notif-item" style="background: ${new Date(notif.created_at).getTime() > lastNotifCheck ? '#fff8bf' : '#fff'}">
        <div class="notif-actions-container">
          <span class="notif-time-new">${escapeHtml(timeText)}</span>
          <button class="notif-delete-btn-new" onclick="deleteNotification('${notif.id}'); event.stopPropagation();" title="${t('notifDeleteTitle')}">×</button>
        </div>
        <div class="tweet-avatar clickable-user" onclick="switchToProfile('${escapeHtml(notif.from_username)}')" style="background-image:url('${avatar}')"></div>
        <div class="tweet-body">
          <div class="tweet-header">
            <span class="tweet-username clickable-user" onclick="switchToProfile('${escapeHtml(notif.from_username)}')">${escapeHtml(nickname)}</span>
            <span class="tweet-handle clickable-user" onclick="switchToProfile('${escapeHtml(notif.from_username)}')">@${escapeHtml(notif.from_username)}</span>
          </div>
          <div class="tweet-text">${actionText} ${linkHtml}</div>
        </div>
      </li>
    `;
  }).join("");
}

function renderUserProfile(username) {
  const profile = profilesState[username];
  const hasSignedUp = !!profile;
  const profileContent = document.getElementById("user-profile-content");
  const profileTimeline = document.getElementById("user-profile-timeline");
  
  if (!profileContent || !profileTimeline) return;

  // If in guest view and viewing own profile, hide everything
  if (isGuestView && username === currentUser.username) {
    profileContent.innerHTML = `<div style="padding: 40px; text-align: center; color: #666; font-style: italic; background: #fff;">${t('profileHiddenGuest')}</div>`;
    profileTimeline.innerHTML = "";
    return;
  }

  const displayName = (profile && profile.nickname) || username;
  const avatarUrl = (profile && profile.avatarUrl) || 
                     `https://images.websim.com/avatar/${encodeURIComponent(username)}`;
  const bannerUrl = (profile && profile.bannerUrl) || DEFAULT_BANNER;
  const bio = (profile && profile.bio && profile.bio.trim()) || "";

  const isUserBanned = bansState.some(b => 
    (b.target_username || "").toLowerCase() === username.toLowerCase() && 
    (b.type === 'perm' || dayjs().isBefore(dayjs(b.expires_at)))
  );

  // Follower logic
  const followers = followsState.filter(f => f.following === username);
  const followerCount = followers.length;
  const isFollowing = followsState.some(f => f.following === username && f.follower === currentUser.username);

  // Total Likes logic
  const userOwnTweets = tweetsState.filter(t => t.username === username);
  const totalLikes = likesState.filter(l => userOwnTweets.some(t => t.id === l.tweet_id)).length;
  const userVerification = getVerification(username);
  let verifiedIcon = "";
  if (userVerification) {
    const vName = escapeHtml(userVerification.badge_name || (userVerification.tier === 'super' ? 'Super Verified' : userVerification.tier === 'regular' ? 'Verified' : 'Special Badge'));
    if (userVerification.tier === 'super') {
      verifiedIcon = `<img src="superverified.png" style="width:20px; height:20px; margin-left:4px; vertical-align:middle;" title="${vName}" />`;
    } else if (userVerification.tier === 'regular') {
      verifiedIcon = `<img src="verified.png" style="width:18px; height:18px; margin-left:4px; vertical-align:middle;" title="${vName}" />`;
    } else if (userVerification.tier === 'custom' && userVerification.badge_url) {
      verifiedIcon = `<img src="${userVerification.badge_url}" style="width:18px; height:18px; margin-left:4px; vertical-align:middle;" title="${vName}" />`;
    }
  }
  const isMe = username === currentUser.username;
  const canFollow = !isUnauthenticated && !isGuestView && !isMe;

  profileContent.innerHTML = `
    <div class="user-profile-header">
      <div class="user-profile-banner" style="background-image:url('${bannerUrl}')">
        ${!hasSignedUp ? `<div class="signup-notice">${t('notSignedUp')}</div>` : ""}
        ${isUserBanned ? `<div class="signup-notice" style="color: #d40d12; border-color: #d40d12; ${!hasSignedUp ? 'top: 40px;' : ''}">${t('userBanned')}</div>` : ""}
      </div>
      <div class="user-profile-info" style="justify-content: space-between; align-items: flex-end;">
        <div style="display: flex; gap: 15px; align-items: flex-end;">
          <div class="user-profile-avatar" style="background-image:url('${avatarUrl}')"></div>
          <div class="user-profile-text">
            <h2 class="user-profile-name" style="display:inline-flex; align-items:center;">${escapeHtml(displayName)}${verifiedIcon}</h2>
            <p class="user-profile-handle">@${escapeHtml(username)}</p>
          </div>
        </div>
        <div style="display:flex; gap:8px;">
          ${!isMe && !isUnauthenticated && !isGuestView ? `
            <button class="dm-action-btn" onclick="window.openDMWith('${escapeHtml(username)}')" title="${t('sendMessage')}">
              <img src="${darkMode ? 'message-dm.png' : 'message-dm (1).png'}" alt="Message" />
            </button>` : ''}
          ${canFollow ? `
            <button class="follow-btn ${isFollowing ? 'unfollow' : ''}" onclick="window.toggleFollow('${escapeHtml(username)}')">
              ${isFollowing ? 'Unfollow' : 'Follow'}
            </button>
          ` : ''}
        </div>
      </div>
      <div style="background: #fff; padding: 0 15px 15px 15px;">
        ${bio ? `<div class="user-profile-bio" style="padding: 0 0 5px 0;">${linkify(escapeHtml(bio))}</div>` : ""}
        <div class="user-profile-stats" style="display: flex; gap: 15px;">
          <div><span>${followerCount}</span> <span>${t('followers')}</span></div>
          <div><span>${totalLikes}</span> <span>${t('totalLikes')}</span></div>
        </div>
      </div>
    </div>
  `;

  // Filter tweets: either they are the author OR they retweeted it
  const userTweets = tweetsState.filter(t => t.username === username);
  renderTweetList(userTweets, profileTimeline);
}

window.toggleFollow = async (username) => {
  if (isUnauthenticated || isGuestView) return;
  const existing = followsState.find(f => f.following === username && f.follower === currentUser.username);
  if (existing) {
    try {
      await followsCollection.delete(existing.id);
    } catch (e) { console.error("Unfollow failed:", e); }
  } else {
    try {
      await followsCollection.create({ following: username, follower: currentUser.username });
      if (username !== currentUser.username) {
        await notificationsCollection.create({
          type: 'follow',
          from_username: currentUser.username,
          target_username: username
        });
      }
    } catch (e) { console.error("Follow failed:", e); }
  }
};

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Simple URL + @username + #hashtag linkifier (text is already escaped)
function linkify(text) {
  const urlPattern = /((https?:\/\/|www\.)[^\s<]+)/gi;
  const atPattern = /(^|\s)@([a-zA-Z0-9_]+)/g;
  const hashPattern = /(^|\s)#([a-zA-Z0-9_]+)/g;

  let result = text.replace(urlPattern, (match) => {
    const url = match.startsWith("http") ? match : "http://" + match;
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${match}</a>`;
  });

  result = result.replace(atPattern, (match, space, handle) => {
    const link = `@${handle}`;
    return `${space}<a href="#" onclick="switchToProfile('${handle}'); return false;">${link}</a>`;
  });

  result = result.replace(hashPattern, (match, space, tag) => {
    const link = `#${tag}`;
    return `${space}<a href="#" onclick="switchToHashtag('${tag}'); return false;">${link}</a>`;
  });

  return result;
}

init().catch((err) => {
  console.error("Failed to initialize app:", err);
});