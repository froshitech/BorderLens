import React, { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { RawShots } from './ResultView.jsx';
import {
  AltArrowLeftLinearIcon,
  PrinterLinearIcon,
  TrashBinTrashLinearIcon,
  InboxLinearIcon,
  CloudLinearIcon,
  WiFiLinearIcon,
  EarthLinearIcon,
  MinusCircleLinearIcon,
  AddCircleLinearIcon,
  CheckLinearIcon,
  Tuning2LinearIcon,
} from '@solar-icons/react';
import PrintOptionsModal from './PrintOptionsModal.jsx';

const PAGE_SIZE = 20;

export default function GalleryView({ sessions, sessionsLoading, activeSession, formatDate, isPrinting,
  onSelect, onBack, onBackToTemplates, onLightbox, onPrint, stripPrintCounts = {}, paperType = 'matte', onPaperTypeChange, printQuality = 'high', onPrintQualityChange,
  stripLayout = 'dual', onStripLayoutChange,
  onDelete, onDeleteMultiple, cloudQrMode = 'local',
  cloudSyncQueue = [], cloudSyncProgress = null, cloudSyncMessage = '', onSyncPendingCloud, onCloudUploadSuccess, onCloudUploadFail }) {
  const [cloudShareUrl, setCloudShareUrl] = useState(null);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState(null);
  const [qrExpanded, setQrExpanded] = useState(false);
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [printCopies, setPrintCopies] = useState(1);
  const [isLandscape, setIsLandscape] = useState(false);
  const [isSelectMode, setIsSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [printFilter, setPrintFilter] = useState('all'); // 'all' | 'printed' | 'unprinted'

  useEffect(() => {
    setPrintCopies(1);
    setIsLandscape(false);
  }, [activeSession?.id]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
    setSelectedIds(new Set());
    setIsSelectMode(false);
  }, [sessions?.length, printFilter]);

  const allSessions = Array.isArray(sessions) ? sessions : [];
  const printedSessionsCount = allSessions.filter(s => (stripPrintCounts[s.stripFilename]?.copies || 0) > 0).length;
  const unprintedSessionsCount = allSessions.length - printedSessionsCount;
  const filteredSessions = allSessions.filter(session => {
    const copies = stripPrintCounts[session.stripFilename]?.copies || 0;
    if (printFilter === 'printed') return copies > 0;
    if (printFilter === 'unprinted') return copies === 0;
    return true;
  });
  const displayedSessions = filteredSessions.slice(0, visibleCount);
  const activePrintRecord = activeSession?.stripFilename ? stripPrintCounts[activeSession.stripFilename] : null;

  const toggleSelectSession = (id) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (filteredSessions.length > 0 && selectedIds.size === filteredSessions.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredSessions.map(s => s.id)));
    }
  };

  const handleBulkDelete = () => {
    if (selectedIds.size === 0) return;
    if (onDeleteMultiple) {
      onDeleteMultiple(Array.from(selectedIds));
      setSelectedIds(new Set());
      setIsSelectMode(false);
    }
  };

  const cancelSelectMode = () => {
    setIsSelectMode(false);
    setSelectedIds(new Set());
  };

  useEffect(() => {
    let cancelled = false;
    if (!activeSession || cloudQrMode !== 'cloud') { setCloudShareUrl(activeSession?.cloudShareUrl || null); setCloudError(null); return undefined; }
    if (activeSession.cloudAssets && activeSession.cloudShareUrl) { setCloudShareUrl(activeSession.cloudShareUrl); return undefined; }
    setCloudLoading(true);
    window.electronAPI.uploadSessionCloud(activeSession.id)
      .then(result => {
        if (!cancelled) setCloudShareUrl(result.cloudShareUrl);
        onCloudUploadSuccess?.(activeSession.id);
      })
      .catch(error => {
        if (!cancelled) setCloudError(error.message);
        onCloudUploadFail?.(activeSession.id, error.message);
      })
      .finally(() => { if (!cancelled) setCloudLoading(false); });
    return () => { cancelled = true; };
  }, [activeSession, cloudQrMode]);
  return (
    <div className={`gallery-view ${activeSession ? 'gallery-view--detail' : ''}`}>
      {!activeSession ? (
        <>
          <div className="gallery-list-header">
            <div className="gallery-list-header-left">
              <button className="back-btn session-back-btn" onClick={onBackToTemplates} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                <AltArrowLeftLinearIcon size={16} /> Choose Template
              </button>
              <h2 className="section-title">Past Sessions</h2>
              {sessions.length > 0 && (
                <span className="gallery-count-badge">
                  {sessions.length} {sessions.length === 1 ? 'session' : 'sessions'}
                </span>
              )}
            </div>

            {sessions.length > 0 && (
              <div className="gallery-list-header-actions">
                <div className="gallery-filter-pills" role="group" aria-label="Filter by print status">
                  <button
                    type="button"
                    className={`gallery-filter-pill ${printFilter === 'all' ? 'gallery-filter-pill--active' : ''}`}
                    onClick={() => setPrintFilter('all')}
                  >
                    All ({allSessions.length})
                  </button>
                  <button
                    type="button"
                    className={`gallery-filter-pill ${printFilter === 'printed' ? 'gallery-filter-pill--active' : ''}`}
                    onClick={() => setPrintFilter('printed')}
                  >
                    Printed ({printedSessionsCount})
                  </button>
                  <button
                    type="button"
                    className={`gallery-filter-pill ${printFilter === 'unprinted' ? 'gallery-filter-pill--active' : ''}`}
                    onClick={() => setPrintFilter('unprinted')}
                  >
                    Not Printed ({unprintedSessionsCount})
                  </button>
                </div>
                {isSelectMode ? (
                  <div className="gallery-bulk-bar">
                    <button
                      type="button"
                      className="bulk-action-btn bulk-action-btn--subtle"
                      onClick={toggleSelectAll}
                    >
                      {filteredSessions.length > 0 && selectedIds.size === filteredSessions.length ? 'Deselect All' : 'Select All'}
                    </button>
                    <button
                      type="button"
                      className="bulk-action-btn bulk-action-btn--danger"
                      disabled={selectedIds.size === 0}
                      onClick={handleBulkDelete}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}
                    >
                      <TrashBinTrashLinearIcon size={16} />
                      Delete Selected ({selectedIds.size})
                    </button>
                    <button
                      type="button"
                      className="bulk-action-btn bulk-action-btn--cancel"
                      onClick={cancelSelectMode}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="action-btn action-btn--outline gallery-select-trigger"
                    onClick={() => setIsSelectMode(true)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', width: 'auto', padding: '0.45rem 1.1rem' }}
                  >
                    <TrashBinTrashLinearIcon size={16} />
                    <span>Select / Bulk Delete</span>
                  </button>
                )}
              </div>
            )}
          </div>
          {(cloudSyncQueue.length > 0 || cloudSyncMessage) && (
            <div className="gallery-sync-banner">
              <div className="gallery-sync-info">
                <CloudLinearIcon size={18} color="var(--accent)" />
                <span>
                  {cloudSyncQueue.length > 0
                    ? `${cloudSyncQueue.length} ${cloudSyncQueue.length === 1 ? 'session' : 'sessions'} waiting to sync to Cloud`
                    : cloudSyncMessage}
                </span>
                {cloudSyncMessage && cloudSyncQueue.length > 0 && (
                  <small className="gallery-sync-status-hint">{cloudSyncMessage}</small>
                )}
              </div>
              {cloudSyncQueue.length > 0 && (
                <button
                  type="button"
                  className="cta-btn gallery-sync-btn"
                  disabled={Boolean(cloudSyncProgress)}
                  onClick={() => onSyncPendingCloud?.()}
                >
                  {cloudSyncProgress
                    ? `Syncing ${cloudSyncProgress.current}/${cloudSyncProgress.total}…`
                    : `Sync Pending Sessions (${cloudSyncQueue.length})`}
                </button>
              )}
            </div>
          )}
          {sessionsLoading && <div className="gallery-loading"><div className="spinner-large" /><p>Loading…</p></div>}
          {!sessionsLoading && sessions.length === 0 && (
            <div className="gallery-empty">
              <span className="gallery-empty-icon" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <InboxLinearIcon size={54} color="var(--text-hint)" />
              </span>
              <p>No sessions yet.</p>
            </div>
          )}
          {!sessionsLoading && sessions.length > 0 && filteredSessions.length === 0 && (
            <div className="gallery-empty">
              <span className="gallery-empty-icon" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <PrinterLinearIcon size={48} color="var(--text-hint)" />
              </span>
              <p>No {printFilter === 'printed' ? 'printed' : 'unprinted'} strips yet.</p>
            </div>
          )}
          {!sessionsLoading && filteredSessions.length > 0 && (
            <>
              <div className="session-grid">
                {displayedSessions.map(session => {
                  const isSelected = selectedIds.has(session.id);
                  const isQueuedSync = cloudSyncQueue.some(q => q.sessionId === session.id);
                  const printRecord = stripPrintCounts[session.stripFilename];
                  const printCopiesCount = printRecord?.copies || 0;
                  return (
                    <div
                      key={session.id}
                      className={`session-card ${isSelectMode ? 'session-card--selectable' : ''} ${isSelected ? 'session-card--selected' : ''}`}
                      onClick={() => (isSelectMode ? toggleSelectSession(session.id) : onSelect(session))}
                    >
                      <span
                        className={`session-print-badge ${printCopiesCount > 0 ? 'session-print-badge--printed' : 'session-print-badge--unprinted'}`}
                        title={printCopiesCount > 0 ? `Printed ${printCopiesCount} time(s) (${printRecord.strips || printCopiesCount} strips)` : 'Not printed yet'}
                      >
                        <PrinterLinearIcon size={12} />
                        {printCopiesCount > 0 ? `Printed ${printCopiesCount}×` : 'Not Printed'}
                      </span>
                      {isQueuedSync && (
                        <span className="session-sync-badge" title="Queued for offline cloud sync">
                          <CloudLinearIcon size={12} /> Queued
                        </span>
                      )}
                      {isSelectMode && (
                        <div className={`session-card-check ${isSelected ? 'session-card-check--active' : ''}`}>
                          {isSelected && <CheckLinearIcon size={14} color="#ffffff" strokeWidth={3} />}
                        </div>
                      )}
                      <img
                        src={session.thumbUrl}
                        alt=""
                        className="session-card-thumb"
                        loading="lazy"
                        decoding="async"
                        onError={e => { e.target.src = session.stripUrl; }}
                      />
                      <div className="session-card-info">
                        <span className="session-card-date">{formatDate(session.date)}</span>
                        <div className="session-card-meta-row">
                          <span className="session-card-count">{session.rawShots.length} shot{session.rawShots.length !== 1 ? 's' : ''}</span>
                          <span className={`session-card-print-meta ${printCopiesCount > 0 ? 'session-card-print-meta--printed' : ''}`}>
                            {printCopiesCount > 0 ? `${printRecord?.strips || printCopiesCount} strips` : '0 prints'}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {visibleCount < filteredSessions.length && (
                <div className="gallery-pagination">
                  <button
                    type="button"
                    className="action-btn action-btn--outline"
                    onClick={() => setVisibleCount(prev => prev + PAGE_SIZE)}
                  >
                    Load More Sessions ({displayedSessions.length} of {filteredSessions.length})
                  </button>
                </div>
              )}
            </>
          )}
        </>
      ) : (
        <div className="gallery-detail-wrap">
          <div className="gallery-detail-header">
            <button className="back-btn session-back-btn" onClick={onBack} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
              <AltArrowLeftLinearIcon size={16} /> Back to Sessions
            </button>
            <span className="gallery-detail-date">{formatDate(activeSession.date)}</span>
            <span className={`gallery-detail-print-pill ${(activePrintRecord?.copies || 0) > 0 ? 'gallery-detail-print-pill--printed' : ''}`}>
              <PrinterLinearIcon size={14} />
              {(activePrintRecord?.copies || 0) > 0
                ? `Printed ${activePrintRecord.copies}× (${activePrintRecord.strips || activePrintRecord.copies} strips)`
                : 'Not printed yet'}
            </span>
          </div>
          <div className={`three-col-layout three-col-layout--gallery ${isLandscape ? 'three-col-layout--landscape' : 'three-col-layout--portrait'}`}>
            <RawShots frames={activeSession.rawShots} activeCss="none" onLightbox={onLightbox} loopUrl={activeSession.loopUrl} reelUrl={activeSession.reelUrl} />
            <div className="three-col-center">
              <img
                src={activeSession.stripUrl}
                alt="Final strip"
                className="final-strip-img"
                onLoad={e => {
                  if (e.target.naturalWidth && e.target.naturalHeight) {
                    setIsLandscape(e.target.naturalWidth > e.target.naturalHeight);
                  }
                }}
                onClick={() => onLightbox(activeSession.stripUrl, 'Final Strip')}
              />
            </div>
            <div className="three-col-right">
              <div className="action-card">
                <h2 className="action-card-title">Share &amp; Print</h2>
                <button type="button" className="qr-wrapper qr-wrapper--interactive" onClick={() => !cloudLoading && setQrExpanded(true)} aria-label="Enlarge QR code">
                  {cloudLoading ? (
                    <div style={{ width: 150, height: 150, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', background: '#ffffff', borderRadius: '12px' }}>
                      <div className="spinner" style={{ width: 28, height: 28 }} />
                      <span style={{ fontSize: '0.75rem', color: '#64748b' }}>Uploading…</span>
                    </div>
                  ) : (
                    <QRCodeSVG value={cloudShareUrl || activeSession.shareUrl} size={150} bgColor="#ffffff" fgColor="#1e2022" level="M" />
                  )}
                </button>
                <p className="qr-status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.35rem' }}>
                  {cloudLoading ? (
                    <><CloudLinearIcon size={15} /> Generating Online QR…</>
                  ) : cloudError ? (
                    <><WiFiLinearIcon size={15} /> Local Wi-Fi QR (Offline Fallback): {cloudError}</>
                  ) : cloudQrMode === 'cloud' ? (
                    <><EarthLinearIcon size={15} /> Online QR (Works on Mobile Data • 7-Day Link)</>
                  ) : (
                    <><WiFiLinearIcon size={15} /> Local Wi-Fi QR</>
                  )}
                </p>

                {/* Copy Quantity Counter */}
                <div className="print-qty-control">
                  <span className="print-qty-label">Print Quantity</span>
                  <div className="print-qty-stepper">
                    <button
                      type="button"
                      className="print-qty-btn"
                      onClick={() => setPrintCopies(prev => Math.max(1, prev - 1))}
                      disabled={isPrinting || printCopies <= 1}
                      aria-label="Decrease copies"
                    >
                      <MinusCircleLinearIcon size={22} />
                    </button>
                    <div className="print-qty-display">
                      <span className="print-qty-num">{printCopies}</span>
                      <span className="print-qty-unit">{printCopies === 1 ? 'copy' : 'copies'}</span>
                    </div>
                    <button
                      type="button"
                      className="print-qty-btn"
                      onClick={() => setPrintCopies(prev => prev + 1)}
                      disabled={isPrinting}
                      aria-label="Increase copies"
                    >
                      <AddCircleLinearIcon size={22} />
                    </button>
                  </div>
                  <p className="print-qty-hint">
                    {isLandscape
                      ? `${printCopies} ${printCopies === 1 ? 'Copy' : 'Copies'} = ${printCopies} 4R ${printCopies === 1 ? 'Photo' : 'Photos'}`
                      : `${printCopies} ${printCopies === 1 ? 'Copy' : 'Copies'} = ${printCopies * (stripLayout === 'single' ? 1 : 2)} ${printCopies * (stripLayout === 'single' ? 1 : 2) === 1 ? 'Strip' : 'Strips'} (${stripLayout === 'single' ? 'Single' : 'Dual on 4x6'})`}
                  </p>
                </div>

                {/* Clean Print Options Modal Trigger */}
                <button
                  type="button"
                  className="print-options-trigger-btn"
                  onClick={() => setShowPrintModal(true)}
                  title="Configure layout, paper media type and print resolution"
                >
                  <div className="print-options-trigger-info">
                    <Tuning2LinearIcon size={16} color="var(--accent)" />
                    <div className="print-options-trigger-text">
                      <strong>{stripLayout === 'single' ? '1 Strip' : '2 Strips'}</strong>
                      <span className="print-options-trigger-dot">•</span>
                      <span>{paperType === 'matte' ? 'Matte' : paperType === 'glossy' ? 'Glossy' : 'Plain'}</span>
                      <span className="print-options-trigger-dot">•</span>
                      <span>{printQuality === 'high' ? '600 DPI' : '300 DPI'}</span>
                    </div>
                  </div>
                  <span className="print-options-trigger-action">Options</span>
                </button>

                <button
                  className={`action-btn action-btn--outline ${isPrinting ? 'action-btn--loading' : ''}`}
                  onClick={() => onPrint(activeSession.stripFilename, printCopies, { paperType, printQuality, stripLayout })}
                  disabled={isPrinting}
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.45rem' }}
                >
                  <PrinterLinearIcon size={18} />
                  <span>{isPrinting ? 'Printing…' : `Print ${printCopies} ${printCopies === 1 ? 'Copy' : 'Copies'}`}</span>
                </button>
                <button
                  className="action-btn action-btn--danger"
                  onClick={() => onDelete(activeSession)}
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.45rem' }}
                >
                  <TrashBinTrashLinearIcon size={18} />
                  <span>Delete Session</span>
                </button>
              </div>
              {qrExpanded && <div className="qr-modal" role="presentation" onClick={() => setQrExpanded(false)}>
                <div className="qr-modal-card" onClick={event => event.stopPropagation()}>
                  <QRCodeSVG value={cloudShareUrl || activeSession.shareUrl} size={Math.min(window.innerWidth * 0.72, 520)} bgColor="#ffffff" fgColor="#1e2022" level="M" />
                  <p>Scan to save your photos</p>
                </div>
              </div>}
              <PrintOptionsModal
                isOpen={showPrintModal}
                onClose={() => setShowPrintModal(false)}
                paperType={paperType}
                onPaperTypeChange={onPaperTypeChange}
                printQuality={printQuality}
                onPrintQualityChange={onPrintQualityChange}
                stripLayout={stripLayout}
                onStripLayoutChange={onStripLayoutChange}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
