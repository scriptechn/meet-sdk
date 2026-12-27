import { useMemo } from 'react';
import { useLocalMedia, useParticipants } from '@scriptechn/meet-react-core';
import { useMeetLabels } from '../components/MeetUi.js';
import type { StageTile } from '../components/Stage.js';
import { formatMeetLabel } from '../theme.js';

/** Normalized tiles for screen shares, the local user, and remote participants, in stage order. */
export function useStageTiles(): readonly StageTile[] {
  const labels = useMeetLabels();
  const { me, participants, activeSpeakerPeerId, remoteStreamsByPeer, consumerScores } =
    useParticipants();
  const { localStreams, micMuted, camOff, screenSharing } = useLocalMedia();

  return useMemo(() => {
    const result: StageTile[] = [];

    if (me && screenSharing && localStreams.screen) {
      result.push({
        key: `${me.peerId}:screen`,
        peerId: me.peerId,
        displayName: formatMeetLabel(labels.screenOf, { name: me.displayName }),
        role: me.role,
        participant: me,
        stream: localStreams.screen,
        isLocal: true,
        isScreenShare: true,
      });
    }

    const remotePeers = participants.filter((peer) => peer.peerId !== me?.peerId);

    for (const peer of remotePeers) {
      const screen = remoteStreamsByPeer[peer.peerId]?.screen;
      if (!screen) continue;
      result.push({
        key: `${peer.peerId}:screen:${screen.consumerId}`,
        peerId: peer.peerId,
        displayName: formatMeetLabel(labels.screenOf, { name: peer.displayName }),
        role: peer.role,
        avatarUrl: peer.avatarUrl,
        participant: peer,
        stream: screen.stream,
        consumerId: screen.consumerId,
        isLocal: false,
        isScreenShare: true,
        paused: screen.paused || screen.producerPaused,
        away: peer.away === true,
        score: consumerScores[screen.consumerId]?.score,
      });
    }

    if (me) {
      result.push({
        key: `${me.peerId}:local`,
        peerId: me.peerId,
        displayName: me.displayName,
        role: me.role,
        avatarUrl: me.avatarUrl,
        participant: me,
        stream: localStreams.webcam,
        isLocal: true,
        isScreenShare: false,
        micMuted,
        camOff,
        isActiveSpeaker: activeSpeakerPeerId === me.peerId,
      });
    }

    for (const peer of remotePeers) {
      const { video, audio } = remoteStreamsByPeer[peer.peerId] ?? {};
      result.push({
        key: `${peer.peerId}:video`,
        peerId: peer.peerId,
        displayName: peer.displayName,
        role: peer.role,
        avatarUrl: peer.avatarUrl,
        participant: peer,
        stream: video?.stream ?? null,
        consumerId: video?.consumerId ?? null,
        isLocal: false,
        isScreenShare: false,
        micMuted: !audio || audio.paused || audio.producerPaused,
        camOff: !video,
        paused: Boolean(video && (video.paused || video.producerPaused)),
        away: peer.away === true,
        isActiveSpeaker: activeSpeakerPeerId === peer.peerId && peer.away !== true,
        score:
          (video ? consumerScores[video.consumerId]?.score : undefined) ??
          (audio ? consumerScores[audio.consumerId]?.score : undefined),
      });
    }

    return result;
  }, [
    labels.screenOf,
    me,
    participants,
    remoteStreamsByPeer,
    consumerScores,
    localStreams.webcam,
    localStreams.screen,
    micMuted,
    camOff,
    screenSharing,
    activeSpeakerPeerId,
  ]);
}
