import React, { useEffect, useState } from 'react';
import {
  AltArrowLeftLinearIcon,
  CameraLinearIcon,
  CameraBoldIcon,
  StarsLinearIcon,
  CheckLinearIcon,
  RefreshLinearIcon,
} from '@solar-icons/react';

export default function CameraView({
  mode, videoRef, dslrLiveImgRef, mirror, isStreamReady, digiCamControlAvailable = true,
  dslrLiveState = {}, onRetryDslrLiveView, onLaunchDigiCamControl,
  isCapturing, isCounting, countdown, betweenShotsCountdown = null,
  shotCount, capturedCount, currentShotIdx, retakingIdx, captureDisabled, onStart, onBack, error, rawFrames = [],
}) {
  const [dslrFrameUrl, setDslrFrameUrl] = useState(null);
  const [dslrFrameFailures, setDslrFrameFailures] = useState(0);

  useEffect(() => {
    const shouldStream = mode === 'dslr' && dslrLiveState?.available && dslrLiveState?.streamUrl;
    if (!shouldStream) {
      setDslrFrameUrl(null);
      setDslrFrameFailures(0);
      return undefined;
    }
    if (isCapturing && !isCounting && betweenShotsCountdown === null) {
      return undefined;
    }

    let cancelled = false;
    let timer = null;

    const loadNextFrame = () => {
      if (cancelled) return;
      const url = `${dslrLiveState.streamUrl}?t=${Date.now()}`;
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (cancelled) return;
        setDslrFrameUrl(url);
        setDslrFrameFailures(0);
        timer = setTimeout(loadNextFrame, 65);
      };
      img.onerror = () => {
        if (cancelled) return;
        setDslrFrameFailures(prev => prev + 1);
        timer = setTimeout(loadNextFrame, 350);
      };
      img.src = url;
    };

    loadNextFrame();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [mode, dslrLiveState?.available, dslrLiveState?.streamUrl, isCapturing, isCounting, betweenShotsCountdown]);
  useEffect(() => {
    const handleShortcut = (event) => {
      const target = event.target;
      const isTyping = target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || target.isContentEditable;
      if (isTyping || isCapturing || isCounting || captureDisabled) return;
      if (event.code !== 'Space' && event.code !== 'Enter') return;
      event.preventDefault();
      onStart();
    };

    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [captureDisabled, isCapturing, isCounting, onStart]);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onRemoteTrigger?.(() => {
      if (isCapturing || isCounting || captureDisabled) return;
      onStart();
    });
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [captureDisabled, isCapturing, isCounting, onStart]);

  useEffect(() => {
    return () => {
      // Unmount cleanup: explicitly stop stream tracks and detach video element when leaving CameraView
      if (videoRef?.current) {
        try {
          if (videoRef.current.srcObject && typeof videoRef.current.srcObject.getTracks === 'function') {
            videoRef.current.srcObject.getTracks().forEach((track) => {
              try { track.stop(); } catch (_) {}
            });
          }
          videoRef.current.pause?.();
          videoRef.current.srcObject = null;
        } catch (_) {}
      }
    };
  }, [videoRef]);

  return (
    <div className="live-fullscreen">
      <button className="live-back-btn" type="button" onClick={onBack} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
        <AltArrowLeftLinearIcon size={18} /> Templates
      </button>
      <div className="live-camera-stage">
        {mode === 'webcam' ? (
          <video ref={videoRef} autoPlay playsInline className="live-video"
            style={{ filter: 'none', transform: mirror ? 'scaleX(-1)' : 'none' }} />
        ) : dslrFrameUrl ? (
          <div className="live-dslr-stream-wrap">
            <img
              ref={dslrLiveImgRef}
              crossOrigin="anonymous"
              src={dslrFrameUrl}
              alt="DSLR Live Preview"
              className="live-video"
              style={{ transform: mirror ? 'scaleX(-1)' : 'none' }}
            />
            {isCapturing && !isCounting && betweenShotsCountdown === null && (
              <div className="live-dslr-capturing-overlay">
                <div className="spinner-large" />
                <p>Capturing Shot {Math.min(currentShotIdx + 1, shotCount)} of {shotCount}…</p>
                <small className="live-dslr-subtext">Triggering DSLR shutter and transferring photo…</small>
              </div>
            )}
          </div>
        ) : (
          <div className={`live-dslr-bg ${isCapturing && !isCounting && betweenShotsCountdown === null ? 'live-dslr-bg--capturing' : ''}`}>
            {isCapturing && !isCounting && betweenShotsCountdown === null ? (
              <>
                <div className="spinner-large" />
                <p>Capturing Shot {Math.min(currentShotIdx + 1, shotCount)} of {shotCount}…</p>
                <small className="live-dslr-subtext">Triggering DSLR shutter and transferring photo…</small>
              </>
            ) : !digiCamControlAvailable ? (
              <>
                <div className="dslr-icon" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <CameraLinearIcon size={52} color="var(--red)" />
                </div>
                <p>digiCamControl Not Found</p>
                <small className="live-dslr-subtext">Choose your digiCamControl folder in Settings → Storage &amp; System.</small>
              </>
            ) : dslrLiveState?.available ? (
              <>
                <div className="spinner-large" />
                <p>Starting DSLR Live View…</p>
                <small className="live-dslr-subtext">
                  {dslrFrameFailures >= 10
                    ? 'Waiting for camera Live View frames. Make sure the DSLR is powered on and connected.'
                    : 'Opening camera live preview via digiCamControl…'}
                </small>
                {dslrFrameFailures >= 10 && onRetryDslrLiveView && (
                  <button type="button" className="live-dslr-action-btn" onClick={onRetryDslrLiveView}>
                    <RefreshLinearIcon size={15} /> Retry Live View
                  </button>
                )}
              </>
            ) : (
              <>
                <div className="dslr-icon" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <CameraLinearIcon size={52} color="var(--accent)" />
                </div>
                <p>DSLR Ready</p>
                <small className="live-dslr-subtext">
                  {dslrLiveState?.launching
                    ? 'Launching digiCamControl for Live View…'
                    : dslrLiveState?.checking
                      ? 'Checking digiCamControl Live View…'
                      : dslrLiveState?.guiRunning
                        ? 'For live preview, enable Webserver (port 5513) in digiCamControl Settings → Webserver.'
                        : 'Capture works now, or launch digiCamControl with Webserver enabled for live preview.'}
                </small>
                <div className="live-dslr-actions">
                  {dslrLiveState?.canLaunchGui && !dslrLiveState?.guiRunning && onLaunchDigiCamControl && (
                    <button
                      type="button"
                      className="live-dslr-action-btn"
                      onClick={onLaunchDigiCamControl}
                      disabled={dslrLiveState?.launching}
                    >
                      <CameraLinearIcon size={15} />
                      {dslrLiveState?.launching ? 'Launching digiCamControl…' : 'Launch digiCamControl Live View'}
                    </button>
                  )}
                  {onRetryDslrLiveView && (
                    <button
                      type="button"
                      className="live-dslr-action-btn"
                      onClick={onRetryDslrLiveView}
                      disabled={dslrLiveState?.checking || dslrLiveState?.launching}
                    >
                      <RefreshLinearIcon size={15} /> Retry Live View
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
        {!isStreamReady && mode === 'webcam' && (
          <div className="live-starting"><div className="spinner-large" /><p>Starting camera…</p></div>
        )}
        {isCounting && (
          <div className="countdown-overlay">
            {shotCount > 1 && <ShotProgress shotCount={shotCount} capturedCount={capturedCount} currentShotIdx={currentShotIdx} />}
            <span key={String(countdown)} className={`countdown-number ${countdown === 'SMILE!' ? 'countdown-smile' : ''}`}>{countdown}</span>
          </div>
        )}
        {!isCounting && betweenShotsCountdown !== null && (
          <div className="live-prep-overlay">
            {shotCount > 1 && <ShotProgress shotCount={shotCount} capturedCount={capturedCount} currentShotIdx={currentShotIdx} />}
            <div className="live-prep-card">
              <span className="live-prep-eyebrow">Nice shot! Strike your next pose</span>
              <strong>Get ready for Shot {Math.min(capturedCount + 1, shotCount)}</strong>
              <span className="live-prep-timer">Next countdown in {betweenShotsCountdown}s</span>
            </div>
          </div>
        )}
        {!isCapturing && !isCounting && (
          <div className="live-action-area">
            {retakingIdx !== null && <div className="live-retake-prompt">Retaking Shot #{retakingIdx + 1}</div>}
            <div className="live-instruction">
              <span className="live-instruction-icon">
                <StarsLinearIcon size={16} />
              </span>
              <span>Strike your best pose! {shotCount} shot{shotCount === 1 ? '' : 's'} will be taken automatically.</span>
            </div>
            <button className="live-cta-btn" onClick={onStart} disabled={captureDisabled} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.65rem' }}>
              <CameraBoldIcon size={24} />
              <span>Start Capture {shotCount > 1 ? `(${shotCount} Shots)` : ''}</span>
              <small className="live-shortcut-hint">Press SPACEBAR or ENTER</small>
            </button>
          </div>
        )}
        {isCapturing && !isCounting && betweenShotsCountdown === null && shotCount > 1 && (
          <ShotProgress shotCount={shotCount} capturedCount={capturedCount} currentShotIdx={currentShotIdx} />
        )}
        {error && <div className="live-error-bar">{error}</div>}
      </div>
      <CapturedShotsSidebar shotCount={shotCount} frames={rawFrames} />
    </div>
  );
}

function CapturedShotsSidebar({ shotCount, frames }) {
  return (
    <aside className="live-shots-sidebar" aria-label="Captured shots">
      <div className="live-shots-sidebar-header">
        <strong>Live shots</strong>
        <span>{frames.length}/{shotCount}</span>
      </div>
      <div className="live-shot-slots">
        {Array.from({ length: shotCount }).map((_, index) => {
          const frame = frames[index];
          return (
            <div className={`live-shot-slot ${frame ? 'live-shot-slot--filled' : ''}`} key={index}>
              {frame ? <img src={frame.url} alt={`Captured shot ${index + 1}`} /> : <span>Shot {index + 1}</span>}
              {frame && (
                <b className="live-shot-check" aria-label="Captured" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <CheckLinearIcon size={12} strokeWidth={2.5} />
                </b>
              )}
              {!frame && <small>Waiting…</small>}
            </div>
          );
        })}
      </div>
    </aside>
  );
}

function ShotProgress({ shotCount, capturedCount, currentShotIdx }) {
  return (
    <div className="live-shot-pill">
      Shot {Math.min(capturedCount + 1, shotCount)} of {shotCount}
      {Array.from({ length: shotCount }).map((_, i) => (
        <span key={i} className={`shot-dot-inline ${i < capturedCount ? 'shot-dot-inline--done' : i === currentShotIdx ? 'shot-dot-inline--active' : ''}`} />
      ))}
    </div>
  );
}
