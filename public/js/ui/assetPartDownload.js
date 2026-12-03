import { useEffect, useState } from '../../vendor/hooks.module.js';
import { html, Button, ProgressBar, Spinner } from './components.js';
import { assetPartDownloader, formatBytes } from '../assetPartDownload.js';
import { t } from '../../../shared/i18n.js';

function partStageLabel(part) {
  if (part.status === 'completed') return t('已完成');
  if (part.status === 'error') return t('校验失败');
  if (part.status === 'waiting_import') return t('下载完成；等待解压');
  if (part.status === 'verifying') return t('正在校验');
  if (part.status === 'downloading') return `${t('下载中')} ${part.percent}%`;
  if (part.status === 'importing') {
    if (part.stage === 'reading_zip') return t('下载完成；正在读取压缩目录…');
    if (part.stage === 'manifest_prepare') return t('下载完成；正在准备清单校验…');
    if (part.stage === 'manifest') {
      return part.manifestTotal > 0
        ? t('下载完成；正在校验清单与写入缓存（{done} / {total}）', { done: part.manifestDone || 0, total: part.manifestTotal })
        : t('下载完成；正在校验清单与写入缓存…');
    }
    if (part.stage === 'saving_cache') return t('下载完成；正在保存缓存索引…');
    if (part.stage === 'committing') return t('下载完成；正在保存安装记录');
    if (part.extractTotal > 0) {
      return t('下载完成；正在解压写入 {pct}%（{done} / {total} 个文件）', {
        pct: part.extractPercent ?? 0,
        done: part.extractDone || 0,
        total: part.extractTotal,
      });
    }
    return t('正在解压写入…');
  }
  return t('排队中');
}

export function formatDownloaderStatus(state) {
  if (!state) return '';
  if (state.phase === 'complete') return t('素材下载与导入完成！');
  if (state.phase === 'paused') return t('下载已暂停');
  if (state.importProgress) {
    const ip = state.importProgress;
    if (ip.stage === 'reading_zip') return t('分包 #{index}：正在读取压缩目录…', { index: ip.partIndex });
    if (ip.stage === 'manifest_prepare') return t('分包 #{index}：正在准备清单校验…', { index: ip.partIndex });
    if (ip.stage === 'manifest') {
      return ip.total > 0
        ? t('分包 #{index}：正在校验清单与写入缓存（{done} / {total} 个文件）', { index: ip.partIndex, done: ip.done || 0, total: ip.total })
        : t('分包 #{index}：正在校验清单与写入缓存…', { index: ip.partIndex });
    }
    if (ip.stage === 'saving_cache') return t('分包 #{index}：正在保存缓存索引…', { index: ip.partIndex });
    if (ip.stage === 'committing') return t('分包 #{index}：正在保存安装记录', { index: ip.partIndex });
    if (ip.total > 0) {
      return t('分包 #{index}：下载完成；正在解压写入 {pct}%（{done} / {total} 个文件）', {
        index: ip.partIndex,
        pct: ip.percent ?? 0,
        done: ip.done || 0,
        total: ip.total,
      });
    }
    return t('分包 #{index}：正在解压写入…', { index: ip.partIndex });
  }
  if (state.finalizingStage === 'worker') return t('正在启用本地素材服务…');
  if (state.finalizingStage === 'credential') return t('正在提交安装凭据…');
  if (state.phase === 'downloading' && state.totalParts > 0 && state.completedParts === state.totalParts) {
    return t('正在完成素材导入…');
  }
  if (state.phase === 'downloading' && state.totalParts > 0) {
    return t('正在下载素材 ({done}/{total})…', { done: state.completedParts, total: state.totalParts });
  }
  if (state.phase === 'downloading' && !state.totalParts) {
    return t('正在获取下载清单…');
  }
  return state.statusText || '';
}

export function SegmentedProgressBar({
  parts = [],
  totalBytes = 0,
  receivedBytes = 0,
  percent = 0,
  completedParts = null,
}) {
  if (!parts.length) {
    return html`<${ProgressBar}
      value=${receivedBytes}
      max=${totalBytes || 1}
      label=${`${percent}% (${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)})`}
    />`;
  }

  const installedCount = completedParts != null ? completedParts : parts.filter((p) => p.status === 'completed').length;

  return html`<div class="asset-parts-progress" data-testid="asset-parts-progress">
    <div class="asset-parts-bar" role="progressbar" aria-label=${t('下载进度')} aria-valuenow=${percent} aria-valuemin="0" aria-valuemax="100">
      ${parts.map((part) => {
        const title = t('分包 #{index} ({size})：{stage}', {
          index: part.index,
          size: formatBytes(part.bytes),
          stage: partStageLabel(part),
        });
        const isIndeterminate = part.status === 'importing' && (
          ['reading_zip', 'manifest_prepare', 'saving_cache', 'committing'].includes(part.stage)
          || (part.stage === 'extracting' && part.extractPercent == null)
          || (part.stage === 'manifest' && !(part.manifestTotal > 0))
        );
        const extractWidth = part.status === 'completed' ? 100 : (part.importPercent ?? 0);
        const stageClass = part.stage && part.stage !== part.status ? ` is-stage-${part.stage}` : '';
        return html`<div
          key=${part.id}
          class=${`asset-part-seg is-${part.status}${stageClass}${isIndeterminate ? ' is-indeterminate' : ''}`}
          title=${title}
          aria-label=${title}
        >
          <div class="asset-part-seg__fill" style=${`width: ${part.percent}%;`}></div>
          <div class="asset-part-seg__extract" style=${`width: ${extractWidth}%;`}></div>
          <span class="asset-part-seg__num">${part.index}</span>
        </div>`;
      })}
    </div>
    <div class="asset-parts-summary">
      <span class="asset-parts-summary__pct">${t('下载进度')}：${percent}% (${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)})</span>
      <span class="asset-parts-summary__count">${t('已安装 {done} / {total} 包', { done: installedCount, total: parts.length })}</span>
    </div>
  </div>`;
}

export function AssetPartDownloadPanel({ onComplete }) {
  const [state, setState] = useState(() => assetPartDownloader.get());

  useEffect(() => {
    const unsubscribe = assetPartDownloader.subscribe(setState);
    return () => {
      unsubscribe();
    };
  }, []);

  const isDownloading = ['downloading', 'verifying', 'importing'].includes(state.phase);
  const checkProgress = state.checkProgress;
  const checkLabel = checkProgress?.stage === 'server_building' ? t('服务器正在构建素材索引，请稍候…')
    : checkProgress?.stage === 'server' ? t('正在检查服务器素材…')
    : checkProgress?.stage === 'manifest' ? t('正在读取素材清单…')
    : checkProgress?.stage === 'worker' ? t('正在启用本地素材…')
    : t('正在检查本地素材…');

  const timeoutLabel = state.errorCode === 'server_index_building' ? t('服务器仍在构建素材索引，等待超时，请重试')
    : state.errorCode === 'cache_read_failed' ? t('读取本地素材缓存超时或失败，请重试')
    : state.errorCode === 'network_unavailable' ? t('网络连接暂不可用，无法完成素材检查，请重试')
    : t('请求超时，请重试');

  return html`<div class="asset-part-downloader" data-testid="asset-part-downloader">
    ${state.phase === 'checking' ? html`
      ${checkProgress?.total > 0 ? html`
        <p role="status">
          ${checkLabel}${' '}
          ${checkProgress.stage === 'local'
            ? t('已检查 {done} / {total} 个分包', checkProgress)
            : t('已完成 {done} / {total} 个文件', checkProgress)}
        </p>
        <${ProgressBar} value=${checkProgress.done} max=${checkProgress.total} size="sm" />
      ` : html`<${Spinner} size="sm" label=${checkLabel} />`}
      ${state.checkSlow ? html`<p class="t-amber" role="status">${t('检查耗时较长，正在自动继续（{stage}）…', { stage: checkLabel })}</p>` : null}
    ` : null}
    ${state.phase === 'idle' ? html`
      ${!state.completedParts && !state.hasStagedParts ? html`<p class="t-lo">${t('初次进入需下载完整素材（包含干员模型、立绘、棋盘与语音包，约 814 MB）。建议在稳定网络下进行。')}</p>` : null}
      <div class="resource-manager__actions">
        <${Button} variant="primary" size="lg" block=${true} onClick=${() => assetPartDownloader.start()}>
          ${state.completedParts || state.hasStagedParts ? t('继续下载') : t('下载完整素材')}
        <//>
      </div>
    ` : null}

    ${isDownloading || state.phase === 'paused' ? html`
      <p class="asset-part-downloader__status" role="status">
        ${isDownloading ? html`<${Spinner} size="sm" />` : null}
        <span>${formatDownloaderStatus(state)}</span>
      </p>
      <${SegmentedProgressBar}
        parts=${state.parts}
        totalBytes=${state.totalBytes}
        receivedBytes=${state.receivedBytes}
        percent=${state.percent}
        completedParts=${state.completedParts}
      />
      ${state.speedText || state.etaText || state.importProgress?.speedText ? html`<div class="asset-part-downloader__stats">
        <span>${state.speedText ? `${t('下载速度')}：${state.speedText}` : (state.importProgress?.speedText ? `${t('解压速度')}：${state.importProgress.speedText}` : '')}</span>
        <span>${state.etaText || ''}</span>
      </div>` : null}
      <div class="resource-manager__actions">
        ${state.phase === 'paused' ? html`
          <${Button} variant="primary" size="md" onClick=${() => assetPartDownloader.resume()}>
            ${t('继续下载')}
          <//>
        ` : html`
          <${Button} size="md" onClick=${() => assetPartDownloader.pause()}>
            ${t('暂停')}
          <//>
        `}
      </div>
    ` : null}

    ${state.phase === 'complete' ? html`
      <p class="t-mint" role="status">${t('所有素材分包已全部校验并解压就绪，可开始游戏！')}</p>
      <div class="resource-manager__actions">
        <${Button} variant="primary" size="lg" block=${true} iconRight="chevrons" onClick=${() => onComplete?.()}>
          ${t('进入大厅')}
        <//>
      </div>
    ` : null}

    ${state.phase === 'check_timeout' ? html`
      <p class="t-amber" role="alert">${timeoutLabel}</p>
      <div class="resource-manager__actions">
        <${Button} variant="primary" size="md" onClick=${() => assetPartDownloader.check({ retry: true })}>
          ${t('重新检查')}
        <//>
      </div>
    ` : null}

    ${state.phase === 'error' ? html`
      <p class="t-amber" role="alert">${state.statusText}</p>
      <div class="resource-manager__actions">
        <${Button} variant="primary" size="md" onClick=${() => assetPartDownloader.resume()}>
          ${t('重试下载')}
        <//>
      </div>
    ` : null}
  </div>`;
}
