<script setup>
    import { ref, onMounted, onUnmounted } from 'vue';
    import { useRoute, useRouter } from 'vue-router';

    // Values must match the server's allowlists in server/guysFilters.js
    // (POSITION_GROUPS keys, CONFERENCES, and seasons from FIRST_STATS_SEASON on).
    const POSITIONS   = ['QB','RB','FB','WR','TE','OL','OT','G','C','DL','DE','DT','LB','DB','CB','S','K','P','LS'];
    const CONFERENCES = [
        'ACC','American Athletic','Big 12','Big East','Big Ten','Conference USA','FBS Independents',
        'Mid-American','Mountain West','Pac-10','Pac-12','SEC','Sun Belt','Western Athletic',
    ];
    const FIRST_STATS_SEASON = 2004;
    const LATEST_SEASON = new Date().getMonth() >= 7 ? new Date().getFullYear() : new Date().getFullYear() - 1;
    const YEARS       = Array.from({ length: LATEST_SEASON - FIRST_STATS_SEASON + 1 }, (_, i) => LATEST_SEASON - i);
    const MAX_QUERY_LENGTH = 200;
    const EXAMPLE_QUERIES = [
        'Prominent Michigan players from the Rich Rod era',
        'Quarterbacks who played for Curt Cignetti',
        'Big 12 running backs from the 2000s',
        'SEC defensive stars from 2010 to 2015',
    ];
    const SCHOOLS = [
        'Air Force','Akron','Alabama','App State','Arizona','Arizona State',
        'Arkansas','Arkansas State','Army','Auburn','Ball State','Baylor',
        'Boise State','Boston College','Bowling Green','Buffalo','BYU','California',
        'Central Michigan','Charlotte','Cincinnati','Clemson','Coastal Carolina','Colorado',
        'Colorado State','Delaware','Duke','East Carolina','Eastern Michigan','Florida',
        'Florida Atlantic','Florida International','Florida State','Fresno State','Georgia','Georgia Southern',
        'Georgia State','Georgia Tech',"Hawai'i",'Houston','Illinois','Indiana',
        'Iowa','Iowa State','Jacksonville State','James Madison','Kansas','Kansas State',
        'Kennesaw State','Kent State','Kentucky','Liberty','Louisiana','Louisiana Tech',
        'Louisville','LSU','Marshall','Maryland','Massachusetts','Memphis',
        'Miami','Miami (OH)','Michigan','Michigan State','Middle Tennessee','Minnesota',
        'Mississippi State','Missouri','Missouri State','Navy','NC State','Nebraska',
        'Nevada','New Mexico','New Mexico State','North Carolina','North Dakota State','Northern Illinois',
        'North Texas','Northwestern','Notre Dame','Ohio','Ohio State','Oklahoma','Oklahoma State',
        'Old Dominion','Ole Miss','Oregon','Oregon State','Penn State','Pittsburgh',
        'Purdue','Rice','Rutgers','Sacramento State','Sam Houston','San Diego State',
        'San José State','SMU','South Alabama','South Carolina','Southern Miss','South Florida',
        'Stanford','Syracuse','TCU','Temple','Tennessee','Texas',
        'Texas A&M','Texas State','Texas Tech','Toledo','Troy','Tulane',
        'Tulsa','UAB','UCF','UCLA','UConn','UL Monroe','UNLV',
        'USC','Utah','Utah State','UTEP','UTSA','Vanderbilt',
        'Virginia','Virginia Tech','Wake Forest','Washington','Washington State','Western Kentucky',
        'Western Michigan','West Virginia','Wisconsin','Wyoming'
    ];

    const FILTER_DEFS = [
        { key: 'position',   label: 'Position',   options: POSITIONS   },
        { key: 'school',     label: 'School',     options: SCHOOLS     },
        { key: 'conference', label: 'Conference', options: CONFERENCES  },
        { key: 'year',       label: 'Year',       options: YEARS,       isYear: true },
    ];

    const route = useRoute();
    const router = useRouter();

    const player = ref(null);
    const statsData = ref(null);
    const loading = ref(false);
    const buttonText = ref('Remember A Guy');
    const statsLoading = ref(false);
    const error = ref(null);
    const videos = ref(null);
    const videosLoading = ref(false);
    const isFilterOpen = ref({position: false, school: false, conference: false, year: false});
    const filters = ref({ position: [], school: [], conference: [], year: [] });
    const groupRefs = ref({});
    const query = ref('');
    const interpretation = ref(null);
    const showAdvanced = ref(false);
    const linkCopied = ref(false);
    let linkCopiedTimer = null;
    const placeholder = `e.g. ${EXAMPLE_QUERIES[Math.floor(Math.random() * EXAMPLE_QUERIES.length)]}`;

    function onDocClick(e) {
        for (const key of Object.keys(isFilterOpen.value)) {
            if (isFilterOpen.value[key] && !groupRefs.value[key]?.contains(e.target)) {
                isFilterOpen.value[key] = false;
            }
        }
    }

    onMounted(() => { document.addEventListener('click', onDocClick); });
    onUnmounted(() => {
        document.removeEventListener('click', onDocClick);
        clearTimeout(linkCopiedTimer);
    });

    onMounted(async () => {
        if (typeof route.query.q === 'string') query.value = route.query.q;
        const id = parseInt(route.query.playerId, 10);
        if (!id) return;

        loading.value = true;
        buttonText.value = 'Loading...';
        const res = await fetch(`/api/guys/player?playerId=${id}`);
        const data = await res.json();

        if (!res.ok) {
            error.value = 'Hmm, we can\'t find this player. Check back later!';
            loading.value = false;
            buttonText.value = 'Remember Someone Else';
            return;
        }
        player.value = data.player;
        statsData.value = data.stats;
        loading.value = false;
        buttonText.value = 'Remember Someone Else';
        fetchVideos(data.player);
    });

    // Searches for a random player matching either the text box or the Advanced dropdowns (never both;
    // toggleAdvanced clears both on every switch, and the server rejects requests that send both).
    // An empty text box and no dropdowns gets a fully
    // random player. On success, the player id goes in the URL (?playerId=) so the result
    // can be shared and the search repeated.
    async function searchPlayers() {
        loading.value = true;
        error.value = null;
        player.value = null;
        statsData.value = null;
        videos.value = null;
        buttonText.value = 'Loading...';

        const q = query.value.trim();
        const params = new URLSearchParams();
        if (q) {
            params.set('q', q);
        } else {
            for (const [key, arr] of Object.entries(filters.value)) {
                for (const val of arr) params.append(key, val);
            }
        }

        let data = {};
        let ok = false;
        try {
            const res = await fetch(`/api/guys/search?${params}`);
            ok = res.ok;
            data = await res.json();
        } catch {
            data = { error: 'Something went wrong. Try again.' };
        }
        interpretation.value = data.interpretation ?? null;
        loading.value = false;
        buttonText.value = 'Remember Someone Else';

        if (!ok) {
            error.value = data.error ?? 'Something went wrong. Try again.';
            return;
        }
        player.value = data.player;
        statsData.value = data.stats;
        fetchVideos(data.player);

        router.replace({ query: { playerId: player.value.id } });
    }

    function reset() {
        player.value = null;
        statsData.value = null;
        error.value = null;
        videos.value = null;
        interpretation.value = null;
        query.value = '';
        buttonText.value = 'Remember A Guy';
        filters.value = { position: [], school: [], conference: [], year: [] };
        router.replace({ query: {} });
    }

    // Switches between the search box (AI search) and the Advanced dropdowns (no AI). Only one is
    // shown at a time, and both are cleared on every switch, so a search only ever uses one of them.
    function toggleAdvanced() {
        showAdvanced.value = !showAdvanced.value;
        query.value = '';
        filters.value = { position: [], school: [], conference: [], year: [] };
        for (const key of Object.keys(isFilterOpen.value)) isFilterOpen.value[key] = false;
    }

    async function fetchVideos(p) {
        videosLoading.value = true;
        videos.value = null;
        const params = new URLSearchParams({
            firstName: p.firstName,
            lastName:  p.lastName,
            position:  p.position?.abbreviation ?? '',
        });
        try {
            const res = await fetch(`/api/guys/videos?${params}`);
            if (res.ok) {
                const data = await res.json();
                videos.value = data.videos;
            }
        } finally {
            videosLoading.value = false;
        }
    }

    // Shares a link to the current player. The URL already holds ?playerId= (set when the player
    // loads), so the link is the current page. Uses the native share sheet where there is one
    // (mostly mobile). Otherwise it copies the link and swaps the icon to a check for 2 seconds.
    async function sharePlayer() {
        const url = window.location.href;
        if (navigator.share) {
            try {
                await navigator.share({ title: `${player.value.firstName} ${player.value.lastName}`, url });
            } catch {
                // The user closed the share sheet.
            }
            return;
        }
        try {
            await navigator.clipboard.writeText(url);
        } catch {
            return;
        }
        linkCopied.value = true;
        clearTimeout(linkCopiedTimer);
        linkCopiedTimer = setTimeout(() => { linkCopied.value = false; }, 2000);
    }

    function uniqueSchools(seasons) {
        return [...new Set(seasons.map(s => s.team.school))].join(', ');
    }

    function formatYearChips(years) {
        if (!years.length) return [];
        const sorted = [...years].sort((a, b) => a - b);
        const ranges = [];
        let start = sorted[0], end = sorted[0];
        for (let i = 1; i < sorted.length; i++) {
            if (sorted[i] === end + 1) {
                end = sorted[i];
            } else {
                ranges.push(start === end ? `${start}` : `${start} - ${end}`);
                start = end = sorted[i];
            }
        }
        ranges.push(start === end ? `${start}` : `${start} - ${end}`);
        return ranges;
    }

    function toggleFilter(filter) {
        for (const [key, arr] of Object.entries(isFilterOpen.value)) {
            if (key === filter) {
                isFilterOpen.value[filter] = !isFilterOpen.value[filter];
            } else {
                isFilterOpen.value[key] = false;
            }
        }
    }

    function isFilterDisabled(f) {
        if (f.key === 'conference') return filters.value.school.length > 0;
        if (f.key === 'school')     return filters.value.conference.length > 0;
        return false;
    }

    function filterLabel(f) {
        const selected = f.isYear
            ? formatYearChips(filters.value.year)
            : filters.value[f.key];
        return selected.length ? selected.join(', ') : f.label;
    }
</script>

<template>
    <h2>REMEMBER SOME GUYS</h2>
    <p>Sit back and be reminded of Some Guys of yore*</p>
    <small>*CFBD's player statistics only go back to 2004</small>
    <button type="button" class="button-alternate search-by" @click="toggleAdvanced">
        {{ showAdvanced ? 'Search by description' : 'Search by filter' }}
    </button>
    <div class="guys">
        <form class="intro" @submit.prevent="searchPlayers">
            <input
                v-show="!showAdvanced"
                v-model="query"
                class="search-input"
                type="text"
                :maxlength="MAX_QUERY_LENGTH"
                :placeholder="placeholder"
                aria-label="Describe the kind of player to remember"
            />
            <div v-show="showAdvanced" class="filters">
                <div v-for="f in FILTER_DEFS" :key="f.key" class="filter-group" :class="{ disabled: isFilterDisabled(f) }" :ref="el => { if (el) groupRefs[f.key] = el }">
                    <div class="filter-list" :class="{ open: isFilterOpen[f.key] }">
                        <label class="checkbox-item filter-name" @click="!isFilterDisabled(f) && toggleFilter(f.key)">
                            {{ filterLabel(f) }}
                            <i class="fa fa-chevron-down" aria-hidden="true"></i>
                        </label>
                        <div class="filter-items">
                            <label v-for="opt in f.options" :key="opt" class="checkbox-item">
                                <input type="checkbox" :value="opt" v-model="filters[f.key]" :disabled="isFilterDisabled(f)" />
                                {{ opt }}
                            </label>
                        </div>
                    </div>
                </div>
            </div>
            <p v-if="interpretation" class="interpretation">Searching for: {{ interpretation }}</p>
            <p v-if="error" class="error-msg">{{ error }}</p>
            <div class="button-row">
                <button type="submit" :class="{ loading }" :disabled="loading">
                    {{ buttonText }}
                </button>
                <button type="button" class="button-alternate reverse" @click="reset">Reset</button>
            </div>
        </form>
        <template v-if="player">
            <div class="player-card">
                <h2>{{ player.firstName }} {{ player.lastName }}</h2>
                <div class="card-right">
                    <div class="meta">
                        <span v-if="player.jersey">#{{ player.jersey }}</span>
                        <span>{{ player.position?.abbreviation || 'N/A' }}</span>
                        <span>{{ uniqueSchools(player.athleteTeams) }}</span>
                    </div>
                    <button
                        type="button"
                        class="share-btn"
                        :title="linkCopied ? 'Link copied' : 'Share this guy'"
                        :aria-label="linkCopied ? 'Link copied' : 'Share this guy'"
                        @click="sharePlayer"
                    >
                        <i class="fa" :class="linkCopied ? 'fa-check' : 'fa-share-alt'" aria-hidden="true"></i>
                    </button>
                </div>
            </div>

            <div v-if="statsLoading" class="stats-loading">Loading stats...</div>

            <template v-else-if="statsData">
                <div class="stat-section">
                    <div class="stat-type"
                        v-for="(stats, key) in statsData"
                    >
                        <h3>{{ key }}</h3>
                        <table>
                            <thead>
                                <tr>
                                    <th>Year</th>
                                    <th>Team</th>
                                    <th
                                        v-for="name in stats.statNames"
                                        :key="name"
                                    >{{ name }}</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr
                                    v-for="season in stats.seasons"
                                >
                                    <td>{{ season.season }}</td>
                                    <td>{{ season.team }}</td>
                                    <td
                                        v-for="col in season.stats"
                                        :key="col"
                                    >{{ col }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
                <p v-if="Object.keys(statsData).length === 0" class="no-stats">
                    No stats found for this player.
                </p>

                <div v-if="videosLoading" class="videos-loading">Loading highlights...</div>
                <div v-else-if="videos?.length" class="video-section">
                    <h3>Highlights</h3>
                    <div class="video-cards">
                        <div
                            v-for="v in videos"
                            :key="v.videoId"
                            class="video-card"
                        >
                            <div class="video-iframe-wrapper">
                                <iframe
                                    :src="`https://www.youtube.com/embed/${v.videoId}`"
                                    :title="v.title"
                                    frameborder="0"
                                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                                    allowfullscreen
                                ></iframe>
                            </div>
                            <div class="video-meta">
                                <span class="video-title">{{ v.title }}</span>
                                <span class="video-channel">{{ v.channel }}</span>
                            </div>
                        </div>
                    </div>
                </div>
            </template>
        </template>
    </div>
</template>

<style scoped lang="scss">
    @use '../assets/base';
    @use '../assets/main.scss';

    small {
        display: block;
        margin-top: 5px;
    }
    button.search-by {
        margin-top: 20px;
        padding: 15px;
    }
    .guys {
        align-items: center;
        display: flex;
        flex-direction: column;
        gap: 50px;
        margin-top: 30px;

        @media screen and (max-width: 600px) {
            gap: 0;
        }
    }

    .intro {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 30px;
        text-align: center;
        width: 100%;
        z-index: 100;

        h2 {
            font-size: 1.8rem;
        }

        p {
            color: base.$color-text;
            font-size: 1.1rem;
            opacity: 0.8;
        }
        .search-input {
            background: base.$color-background;
            border: 1px solid base.$ptku-blue;
            border-radius: 6px;
            color: base.$color-text;
            font: inherit;
            font-size: 1rem;
            max-width: 700px;
            padding: 12px 14px;
            width: 100%;

            &:focus {
                border-color: base.$ptku-pink;
                outline: none;
            }
            &::placeholder {
                color: base.$color-text;
                opacity: 0.45;
            }
        }
        .interpretation {
            font-size: 0.9rem;
        }
        .filters {
            display: flex;
            flex-wrap: wrap;
            gap: 16px;
            height: 51.43px;
            justify-content: center;
            width: 100%;
        }
    
        .filter-group {
            flex: 1;
            font-weight: 700;
            height: 43px;
            letter-spacing: 1.4px;
            min-width: 120px;
            position: relative;

            &.disabled {
                opacity: 0.35;
                pointer-events: none;
            }
        }

        .filter-list {
            background: base.$color-background;
            border: 1px solid base.$ptku-blue;
            border-radius: 6px;
            position: absolute;
            top: 0;
            width: 100%;
    
            &:focus-within {
                border-color: base.$ptku-pink;
            }
            &.open {
                z-index: 1;
                
                .filter-items {
                    background: transparent;
                    height: 240px;
                }
                .checkbox-item.filter-name {
                    i {
                        transform: rotate(180deg);
                    }
                }
            }
    
            .filter-items {
                background: base.$color-background;
                height: 0px;
                overflow-y: scroll;
                position: relative;
                transition: height 0.3s;
                z-index: 1;
            }
        }
    
        .checkbox-item {
            align-items: center;
            cursor: pointer;
            display: flex;
            font-size: 0.85rem;
            gap: 8px;
            padding: 4px 10px;
    
            &:hover {
                background: rgba(base.$ptku-blue, 0.1);
            }
    
            input[type="checkbox"] {
                accent-color: base.$ptku-blue;
                cursor: pointer;
                flex-shrink: 0;
            }
    
            &.filter-name {
                display: block;
                height: 40px;
                overflow: hidden;
                padding-right: 30px;
                padding: 9px 30px 9px 10px;
                position: relative;
                text-align: left;
                text-overflow: ellipsis;
                white-space: nowrap;
    
                i {
                    right: 10px;
                    position: absolute;
                    top: 12px;
                    transition: transform 0.3s;
                }
            }
        }
        
        @media screen and (max-width: 700px) {
            .filters {
                flex-direction: column;
                height: auto;
            }
            .filter-group {
                flex: auto;
            }
        }
    }

    .button-row {
        display: flex;
        font-weight: 700;
        gap: 12px;
        letter-spacing: 1.4px;
    }

    .error-msg {
        color: base.$incorrect-red;
        opacity: 1 !important;
    }

    .player-card {
        align-items: center;
        border: 2px solid base.$ptku-blue;
        border-radius: 12px;
        display: flex;
        flex-wrap: wrap;
        gap: 30px;
        justify-content: space-between;
        max-width: 700px;
        padding: 20px 28px;
        width: 100%;

        h2 {
            font-size: 1.6rem;
            font-weight: bold;
        }

        .meta {
            align-items: center;
            display: flex;
            font-family: base.$inter;
            font-size: 0.8rem;
            font-weight: 900;
            gap: 16px;
            letter-spacing: 0.05em;
            text-transform: uppercase;
            white-space: nowrap;

            span {
                position: relative;

                &::after {
                    content: '·';
                    position: absolute;
                    right: -11px;
                    font-size: 1.1rem;
                    top: 50%;
                    transform: translateY(-50%);
                }
                &:last-of-type::after {
                    content: none;
                }
            }
        }

        .card-right {
            align-items: center;
            display: flex;
            gap: 20px;
        }

        .share-btn {
            border-radius: 8px;
            font-size: 1rem;
            line-height: 1;
            padding: 8px 10px;
        }

        .schools {
            color: base.$color-text;
            font-size: 0.9rem;
            opacity: 0.9;
        }

        @media screen and (max-width: 600px) {
            flex-direction: column;
            justify-content: flex-start;
            gap: 5px;
            padding: 10px 15px;
            margin-top: 50px;
        }
    }

    .stats-loading {
        opacity: 0.6;
    }

    .stat-section {
        display: flex;
        flex-flow: column nowrap;
        gap: 30px;
        max-width: 700px;
        width: 100%;

        .stat-type {
            &:nth-of-type(even) h3 {
                color: base.$ptku-pink;
            }
            h3 {
                color: base.$ptku-blue;
                font-size: 0.85rem;
                font-weight: bold;
                letter-spacing: 0.08em;
                text-transform: uppercase;
            }
            table {
                border-collapse: collapse;
                font-size: 0.9rem;
                width: 100%;

                th, td {
                    padding: 8px 12px;
                    text-align: right;

                    &:first-child, &:nth-child(2) {
                        text-align: left;
                    }
                }
                td {
                    font-weight: 700;
                    letter-spacing: 0.7px;
                    text-transform: uppercase;
                }
                th {
                    border-bottom: 1px solid base.$ptku-pink;
                    color: base.$color-text;
                    font-size: 0.75rem;
                    font-weight: bold;
                    letter-spacing: 0.05em;
                    opacity: 0.5;
                    text-transform: uppercase;
                }
                tbody tr {
                    &:nth-of-type(even) {
                        color: base.$ptku-pink;
                        border-bottom: 1px solid base.$ptku-pink;
                    }
                    &:nth-of-type(odd) {
                        color: base.$ptku-blue;
                        border-bottom: 1px solid base.$ptku-blue;
                    }
                }
            }
        }

        @media screen and (max-width: 600px) {
            gap: 20px;
            margin-top: 30px;
            overflow-x: scroll;
            width: 100%;
        }
    }

    .no-stats {
        opacity: 0.5;
        font-size: 0.9rem;
    }

    .videos-loading {
        opacity: 0.6;
        font-size: 0.9rem;
    }

    .video-section {
        max-width: 700px;
        width: 100%;

        h3 {
            color: base.$ptku-blue;
            font-size: 0.85rem;
            font-weight: bold;
            letter-spacing: 0.08em;
            margin-bottom: 12px;
            text-transform: uppercase;
        }
        .video-cards {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 20px;
            
            .video-card {
                border: 2px solid base.$ptku-blue;
                border-radius: 8px;
                display: flex;
                flex-direction: column;
                gap: 10px;
                overflow: hidden;
            }
        }
    
    
        .video-iframe-wrapper {
            aspect-ratio: 16 / 9;
            width: 100%;
    
            iframe {
                display: block;
                height: 100%;
                width: 100%;
            }
        }
    
        .video-meta {
            display: flex;
            flex-direction: column;
            gap: 4px;
            padding: 0 14px 12px;
        }
    
        .video-title {
            display: -webkit-box;
            font-size: 0.9rem;
            line-clamp: 2;
            overflow: hidden;
            -webkit-box-orient: vertical;
            -webkit-line-clamp: 2;
        }
    
        .video-channel {
            color: base.$color-text;
            font-size: 0.75rem;
            opacity: 0.5;
        }

        @media screen and (max-width: 600px) {
            margin-top: 30px;

            .video-cards {
                grid-template-columns: 1fr;
            }
        }
    }

</style>