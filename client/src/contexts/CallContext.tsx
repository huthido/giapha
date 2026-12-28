import { createContext, useContext, useState, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import SimplePeer from 'simple-peer';
import { useSocket } from './SocketContext';
import type { IncomingCall } from '../types';

interface RemoteStream { userId: string; stream: MediaStream; }

interface CallContextType {
  incomingCall: IncomingCall | null;
  activeCall: { convId: string; type: 'audio' | 'video' } | null;
  localStream: MediaStream | null;
  remoteStreams: RemoteStream[];
  callUser: (to: string, convId: string, type: 'audio' | 'video') => void;
  acceptCall: () => void;
  declineCall: () => void;
  endCall: () => void;
  toggleMute: () => boolean;
  toggleCamera: () => boolean;
}

const CallContext = createContext<CallContextType | null>(null);

export function CallProvider({ children }: { children: ReactNode }) {
  const { socket } = useSocket();
  const [incomingCall, setIncomingCall] = useState<IncomingCall | null>(null);
  const [activeCall, setActiveCall] = useState<{ convId: string; type: 'audio' | 'video' } | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<RemoteStream[]>([]);
  const peersRef = useRef<Map<string, SimplePeer.Instance>>(new Map());
  const localStreamRef = useRef<MediaStream | null>(null);
  // Cuộc gọi đi đang chờ bắt máy: người được gọi → hội thoại.
  const outgoingRef = useRef<Map<string, string>>(new Map());

  const getMedia = async (type: 'audio' | 'video') => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: type === 'video',
    });
    localStreamRef.current = stream;
    setLocalStream(stream);
    return stream;
  };

  const createPeer = (targetUserId: string, initiator: boolean, stream: MediaStream) => {
    const peer = new SimplePeer({ initiator, stream, trickle: true,
      config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] } });

    peer.on('signal', data => {
      if (initiator) {
        socket?.emit('webrtc-offer', { to: targetUserId, offer: data, convId: activeCall?.convId });
      } else {
        socket?.emit('webrtc-answer', { to: targetUserId, answer: data, convId: activeCall?.convId });
      }
    });

    peer.on('stream', remoteStream => {
      setRemoteStreams(prev => {
        const filtered = prev.filter(r => r.userId !== targetUserId);
        return [...filtered, { userId: targetUserId, stream: remoteStream }];
      });
    });

    peer.on('close', () => {
      setRemoteStreams(prev => prev.filter(r => r.userId !== targetUserId));
      peersRef.current.delete(targetUserId);
    });

    peersRef.current.set(targetUserId, peer);
    return peer;
  };

  const stopAllStreams = () => {
    localStreamRef.current?.getTracks().forEach(t => t.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    peersRef.current.forEach(p => p.destroy());
    peersRef.current.clear();
    outgoingRef.current.clear();
    setRemoteStreams([]);
  };

  useEffect(() => {
    if (!socket) return;

    socket.on('incoming-call', (data: IncomingCall) => setIncomingCall(data));

    socket.on('call-accepted', ({ from, convId }: { from: string; convId: string }) => {
      // Chỉ phản hồi khi chính mình đang gọi đúng người này, đúng hội thoại này.
      // Tuyệt đối không tự bật camera/micro theo một sự kiện từ bên ngoài.
      if (outgoingRef.current.get(from) !== convId) return;
      const stream = localStreamRef.current;
      if (!stream) return;
      outgoingRef.current.delete(from);
      socket.emit('join-call-room', convId);
      createPeer(from, true, stream);
    });

    socket.on('call-declined', ({ from }: { from?: string } = {}) => {
      if (!from || !outgoingRef.current.has(from)) return;
      outgoingRef.current.delete(from);
      if (outgoingRef.current.size === 0 && peersRef.current.size === 0) {
        stopAllStreams();
        setActiveCall(null);
      }
    });

    socket.on('call-ended', ({ from }: { from: string }) => {
      // Người gọi huỷ khi máy mình còn đang đổ chuông → đóng hộp thoại cuộc gọi đến
      setIncomingCall(prev => (prev?.from === from ? null : prev));
      // Bỏ qua nếu người này không thuộc cuộc gọi hiện tại của mình. Ngoại lệ: mình vừa
      // bắt máy, chưa kịp nối với ai (chưa có peer) thì người gọi cúp — vẫn phải kết thúc.
      const inMyCall = peersRef.current.has(from) || outgoingRef.current.has(from);
      const waitingAlone = peersRef.current.size === 0 && outgoingRef.current.size === 0;
      if (!inMyCall && !waitingAlone) return;
      outgoingRef.current.delete(from);
      peersRef.current.get(from)?.destroy();
      peersRef.current.delete(from);
      setRemoteStreams(prev => prev.filter(r => r.userId !== from));
      if (peersRef.current.size === 0 && outgoingRef.current.size === 0) {
        // Không còn ai trong cuộc gọi → rời phòng trên server, tránh bị coi là vẫn đang gọi
        if (activeCall) socket.emit('leave-call-room', activeCall.convId);
        stopAllStreams();
        setActiveCall(null);
      }
    });

    socket.on('user-joined-call', async ({ userId }: { userId: string }) => {
      const stream = localStreamRef.current;
      if (!stream || peersRef.current.has(userId)) return;
      createPeer(userId, false, stream);
    });

    socket.on('user-left-call', ({ userId }: { userId: string }) => {
      peersRef.current.get(userId)?.destroy();
      peersRef.current.delete(userId);
      setRemoteStreams(prev => prev.filter(r => r.userId !== userId));
    });

    socket.on('room-users', async ({ users }: { users: string[] }) => {
      const stream = localStreamRef.current;
      if (!stream) return;
      // Bỏ qua người đã có kết nối (tránh tạo hai peer cho cùng một người)
      for (const uid of users) {
        if (!peersRef.current.has(uid)) createPeer(uid, true, stream);
      }
    });

    socket.on('webrtc-offer', ({ from, offer }: { from: string; offer: RTCSessionDescriptionInit }) => {
      const stream = localStreamRef.current;
      if (!stream) return;
      const peer = peersRef.current.get(from) || createPeer(from, false, stream);
      peer.signal(offer);
    });

    socket.on('webrtc-answer', ({ from, answer }: { from: string; answer: RTCSessionDescriptionInit }) => {
      peersRef.current.get(from)?.signal(answer);
    });

    socket.on('webrtc-ice-candidate', ({ from, candidate }: { from: string; candidate: SimplePeer.SignalData }) => {
      peersRef.current.get(from)?.signal(candidate);
    });

    return () => {
      socket.off('incoming-call');
      socket.off('call-accepted');
      socket.off('call-declined');
      socket.off('call-ended');
      socket.off('user-joined-call');
      socket.off('user-left-call');
      socket.off('room-users');
      socket.off('webrtc-offer');
      socket.off('webrtc-answer');
      socket.off('webrtc-ice-candidate');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- createPeer chỉ đọc socket, activeCall và các ref
  }, [socket, activeCall]);

  const callUser = async (to: string, convId: string, type: 'audio' | 'video') => {
    const stream = await getMedia(type);
    setActiveCall({ convId, type });
    outgoingRef.current.set(to, convId);
    socket?.emit('call-user', { to, convId, type });
    localStreamRef.current = stream;
  };

  const acceptCall = async () => {
    if (!incomingCall) return;
    const stream = await getMedia(incomingCall.type);
    setActiveCall({ convId: incomingCall.convId, type: incomingCall.type });
    socket?.emit('call-accepted', { to: incomingCall.from, convId: incomingCall.convId });
    socket?.emit('join-call-room', incomingCall.convId);
    setIncomingCall(null);
    localStreamRef.current = stream;
  };

  const declineCall = () => {
    if (!incomingCall) return;
    socket?.emit('call-declined', { to: incomingCall.from });
    setIncomingCall(null);
  };

  const endCall = () => {
    if (!activeCall) return;
    // Báo cho cả người đang kết nối lẫn người còn đang đổ chuông (chưa bắt máy)
    const targets = new Set([...peersRef.current.keys(), ...outgoingRef.current.keys()]);
    targets.forEach(to => socket?.emit('call-ended', { to, convId: activeCall.convId }));
    socket?.emit('leave-call-room', activeCall.convId);
    stopAllStreams();
    setActiveCall(null);
  };

  const toggleMute = () => {
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (track) { track.enabled = !track.enabled; return !track.enabled; }
    return false;
  };

  const toggleCamera = () => {
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (track) { track.enabled = !track.enabled; return !track.enabled; }
    return false;
  };

  return (
    <CallContext.Provider value={{
      incomingCall, activeCall, localStream, remoteStreams,
      callUser, acceptCall, declineCall, endCall, toggleMute, toggleCamera,
    }}>
      {children}
    </CallContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- hook đi kèm provider trong cùng file
export function useCall() {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error('useCall must be used within CallProvider');
  return ctx;
}
