// Fork segmented asset downloader controls inserted into StorageSection (ui/settings.js).
import { useEffect, useRef, useState } from '../../vendor/hooks.module.js';
import { html, Fragment, Button, Spinner, confirmDialog } from '../ui/components.js';
import { assetPartDownloader } from '../assetPartDownload.js';
import { SegmentedProgressBar, formatDownloaderStatus } from '../ui/assetPartDownload.js';
import { t } from '../../../shared/i18n.js';

/**
 * Segmented asset repair / resume / reinstall controls and progress readout for Settings -> 素材存储.
 * @param {{ importing?: boolean }} [props]
 */
export function StorageAssetDownloadControls({ importing = false } = {}) {
  const [download, setDownload] = useState(() => assetPartDownloader.get());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = assetPartDownloader.subscribe(setDownload);
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, []);

  const downloading = ['downloading', 'verifying', 'importing', 'checking'].includes(download.phase);
  const reinstall = async () => {
    const ok = await confirmDialog({
      title: t('重新安装素材'),
      text: t('将重新下载完整素材，可能需要较长时间并消耗流量。'),
      okText: t('重新安装素材'),
    });
    if (ok && mountedRef.current) void assetPartDownloader.reinstall();
  };

  return html`<${Fragment}>
    <div class="set-storage__actions">
      <${Button} size="sm" disabled=${downloading || importing} onClick=${() => void assetPartDownloader.start()}>${t('检查并修复素材')}<//>
      ${downloading && download.phase !== 'checking' ? html`<${Button} size="sm" onClick=${() => assetPartDownloader.pause()}>${t('暂停')}<//>` : null}
      ${download.phase === 'paused' || download.phase === 'error' ? html`<${Button} size="sm" disabled=${importing} onClick=${() => void assetPartDownloader.resume()}>${download.phase === 'paused' ? t('继续下载') : t('重试下载')}<//>` : null}
    </div>
    <details><summary>${t('高级操作')}</summary>
      <${Button} size="sm" disabled=${downloading || importing} onClick=${() => void reinstall()}>${t('重新安装素材')}<//>
    </details>
    ${download.parts.length ? html`<${SegmentedProgressBar}
      parts=${download.parts}
      totalBytes=${download.totalBytes}
      receivedBytes=${download.receivedBytes}
      percent=${download.percent}
      completedParts=${download.completedParts}
    />` : null}
    ${download.speedText || download.etaText || download.importProgress?.speedText ? html`<div class="asset-part-downloader__stats">
      <span>${download.speedText ? `${t('下载速度')}：${download.speedText}` : (download.importProgress?.speedText ? `${t('解压速度')}：${download.importProgress.speedText}` : '')}</span>
      <span>${download.etaText || ''}</span>
    </div>` : null}
    <p class="asset-part-downloader__status" role="status">
      ${downloading && download.phase !== 'checking' ? html`<${Spinner} size="sm" />` : null}
      <span>${formatDownloaderStatus(download)}</span>
    </p>
  <//>`;
}
