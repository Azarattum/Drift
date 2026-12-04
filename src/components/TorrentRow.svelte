<script lang="ts">
  import {
    ArrowDown,
    ArrowUp,
    Check,
    ChevronRight,
    File,
    Folder,
    Film,
    LoaderCircle,
    MoreHorizontal,
    Pause,
    Play,
    Square,
    Zap,
  } from '@lucide/svelte';
  import { client } from '../lib/client.svelte';
  import { bytes, duration, percent, speed } from '../lib/format';
  import { stage } from '../lib/stage';
  import { videoFiles } from '../lib/playback';
  import { transferControl } from '../lib/transfer-control';
  import type { Torrent } from '../lib/types';
  let {
    torrent: t,
    selected,
    open,
    watch,
    menu,
    menuOpen = false,
  }: {
    torrent: Torrent;
    selected: boolean;
    open: () => void;
    watch: () => void;
    menu: (e: MouseEvent, t: Torrent) => void;
    menuOpen?: boolean;
  } = $props();
  let s = $derived(stage(t));
  let verifying = $derived(t.status === 1 || t.status === 2);
  let detail = $derived(verifying ? s.detail : t.errorString || s.detail);
  let full = $derived(client.isFullSpeed(t));
  let control = $derived(transferControl(t));
  let available = $state(false);
  let probing = false;
  let checkedAt = 0;
  let canWatch = $derived(
    t.metadataPercentComplete >= 1 &&
      (available ||
        videoFiles(t.files || (client.details?.id === t.id ? client.details.files : [])).length >
          0),
  );
  async function probeVideo() {
    if (t.metadataPercentComplete < 1 || probing || Date.now() - checkedAt < 60000) return;
    probing = true;
    try {
      const result = await client.rpc.call<{ torrents: Torrent[] }>('torrent-get', {
        ids: [t.id],
        fields: ['id', 'files'],
      });
      available = videoFiles(result.torrents[0]?.files).length > 0;
      checkedAt = Date.now();
    } catch {
      /* Retry on the next hover when the connection recovers. */
    } finally {
      probing = false;
    }
  }
</script>

<div
  class="torrent-row"
  onpointerenter={probeVideo}
  onfocusin={probeVideo}
  class:selected
  class:menu-open={menuOpen}
  data-testid="torrent-row"
  role="option"
  aria-selected={selected}
  tabindex="0"
  onclick={(e) => client.select(t, e)}
  ondblclick={open}
  oncontextmenu={(e) => {
    e.preventDefault();
    menu(e, t);
  }}
  onkeydown={(e) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter') open();
    if (e.key === ' ') {
      e.preventDefault();
      client.select(t);
    }
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      menu(e as unknown as MouseEvent, t);
    }
  }}
>
  <div class="torrent-icon" class:complete={t.percentDone === 1}>
    {#if t.metadataPercentComplete < 1}<LoaderCircle
        size={18}
        class="slow-spin"
      />{:else if t.percentDone === 1}<Check size={19} />{:else if (t.fileCount || 0) > 1}<Folder
        size={18}
      />{:else}<File size={18} />{/if}
  </div>
  <div class="torrent-main">
    <div class="torrent-name" title={t.name}>{t.name}</div>
    <div class="torrent-subline">
      <span
        class="stage"
        class:blue={s.tone === 'blue'}
        class:amber={s.tone === 'amber'}
        class:red={s.tone === 'red'}
        class:green={s.tone === 'green'}
        ><span
          class="status-dot"
          class:pulse={s.active && t.rateDownload === 0 && t.rateUpload === 0}
        ></span><span class="stage-label" title={s.label}>{s.label}</span></span
      ><span
        class="mobile-row-speeds"
        class:download={t.rateDownload > 0}
        class:upload={t.rateDownload <= 0 && t.rateUpload > 0}
      >
        {#if t.rateDownload > 0}<ArrowDown size={14} />{speed(
            t.rateDownload,
          )}{:else if t.rateUpload > 0}<ArrowUp size={14} />{speed(t.rateUpload)}{/if}
      </span><span class="size muted" title={detail}
        >{verifying || t.errorString || s.tone === 'amber' || s.tone === 'red'
          ? detail
          : t.metadataPercentComplete < 1
            ? 'Retrieving file list'
            : `${bytes(t.sizeWhenDone)}${t.percentDone < 1 ? ` · ${percent(t.percentDone)}` : ''}`}</span
      >{#if t.bandwidthPriority === 1 || t.bandwidthPriority === -1}<span
          class="torrent-priority"
          title="Bandwidth priority relative to other torrents"
          >{#if t.bandwidthPriority === 1}<ArrowUp size={12} />High priority{:else}<ArrowDown
              size={12}
            />Low priority{/if}</span
        >{/if}
      {#if full && client.fullSpeedAvailable && t.percentDone < 1}<span
          class="full-indicator"
          title={!client.fullSpeedAvailable
            ? 'Full speed controller is unavailable'
            : client.fullSpeedApplied(t)
              ? 'Full speed active'
              : 'Waiting for controller'}
          ><Zap size={11} />{!client.fullSpeedAvailable
            ? 'Controller unavailable'
            : client.fullSpeedApplied(t)
              ? 'Full speed'
              : 'Applying…'}</span
        >{/if}
    </div>
    <div
      class="row-progress"
      class:finished={t.percentDone === 1 && t.status !== 2}
      class:indeterminate={s.active && s.progress === undefined}
    >
      <span
        style={`width:${Math.max(0, Math.min(100, (s.progress || 0) * 100))}%;background:${s.tone === 'green' ? 'var(--teal)' : s.tone === 'red' ? 'var(--red)' : 'var(--blue)'}`}
      ></span>
    </div>
  </div>
  <div class="row-stage-detail muted" title={detail}>{detail}</div>
  <div class="row-metrics">
    <div class="row-speeds">
      {#if t.rateDownload > 0}<span class="download" title="Download speed"
          ><ArrowDown size={16} />{speed(t.rateDownload)}</span
        >{/if}
      {#if t.rateUpload > 0}<span class="upload" title="Upload speed"
          ><ArrowUp size={16} />{speed(t.rateUpload)}</span
        >{/if}
    </div>
    {#if t.status === 4 && t.rateDownload > 0 && t.percentDone < 1 && t.eta >= 0}<div
        class="row-eta muted"
      >
        {duration(t.eta)} left
      </div>{/if}
  </div>
  <div class="row-actions">
    <button
      class="icon-button row-toggle"
      disabled={!client.online || client.busy.has(t.id)}
      aria-label={`${control.label} ${t.name}`}
      title={control.label}
      onclick={(e) => {
        e.stopPropagation();
        void client.safeAction(control.method, [t.id]);
      }}
      >{#if control.icon === 'play'}<Play size={15} />{:else if control.icon === 'stop'}<Square
          size={15}
        />{:else}<Pause size={15} />{/if}</button
    >{#if client.fullSpeedAvailable && t.percentDone < 1}<button
        class="icon-button row-boost"
        class:full
        aria-pressed={full}
        aria-label={`${full ? 'Disable' : 'Enable'} Full speed for ${t.name}`}
        title={full ? 'Restore automatic limits' : 'Full speed · bypass automatic limits'}
        onclick={(e) => {
          e.stopPropagation();
          void client.fullSpeed(t);
        }}><Zap size={16} /><span>Full speed</span></button
      >{/if}{#if canWatch}<button
        class="icon-button row-watch"
        aria-label={`Watch video for ${t.name}`}
        title="Watch video"
        onclick={(e) => {
          e.stopPropagation();
          watch();
        }}><Film size={16} /></button
      >{/if}<button
      class="icon-button row-menu"
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      aria-label={`Actions for ${t.name}`}
      onclick={(e) => {
        e.stopPropagation();
        menu(e, t);
      }}><MoreHorizontal size={16} /></button
    ><button
      class="icon-button mobile-detail"
      aria-label={`Details for ${t.name}`}
      onclick={(e) => {
        e.stopPropagation();
        client.select(t);
        open();
      }}><ChevronRight size={16} /></button
    >
  </div>
</div>
