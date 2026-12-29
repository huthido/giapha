import { createContext, useContext, useState, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import SimplePeer from 'simple-peer';
import { useSocket } from './SocketContext';
import { useToast } from '../components/ui/Toast';
import type { IncomingCall } from '../types';

// Thời gian đổ chuông tối đa. Phải ngắn hơn TTL của server (RING_TTL_MS = 90 giây trong
// server/src/socket/callHandler.ts) để client luôn tự kết thúc trước khi server thôi nhận.
const RING_TIMEOUT_MS = 60_000;

/** Câu báo cho người dùng khi không bật được micro/camera (lỗi của getUserMedia). */
function mediaErrorMessage(err: unknown, type: 'audio' | 'video'): string {
  const device = type === 'video' ? 'micro và camera' : 'micro';
  if (!navigator.mediaDevices?.getUserMedia) {
    return 'Trình duyệt không cho gọi ở trang này (cần mở bằng HTTPS).';
  }
  const name = typeof err === 'object' && err !== null && 'name' in err ? String(err.name) : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return `Chưa được cấp quyền dùng ${device}. Hãy cho phép trong cài đặt trình duyệt rồi thử lại.`;
    case 'NotFoundError':
    case 'OverconstrainedError':
      return `Không tìm thấy ${device} trên thiết bị này.`;
    case 'NotReadableError':
    case 'AbortError':
      return `Không dùng được ${device}: thiết bị đang bận hoặc gặp lỗi.`;
    default:
      return `Không bật được ${device}.`;
  }
}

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
  const { showToast } = useToast();
  const [incomingCall, setIncomingCall] = useState<IncomingCall | null>(null);
  const [activeCall, setActiveCall] = useState<{ convId: string; type: 'audio' | 'video' } | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<RemoteStream[]>([]);
  const peersRef = useRef<Map<string, SimplePeer.Instance>>(new Map());
  const localStreamRef = useRef<MediaStream | null>(null);
  // Cuộc gọi đi đang chờ bắt máy: người được gọi → hội thoại.
  const outgoingRef = useRef<Map<string, string>>(new Map());
  // Hội thoại của cuộc gọi hiện tại. Dùng ref để handler socket luôn đọc được giá trị
  // mới nhất, kể cả khi sự kiện tới trước lúc React kịp render lại.
  const callConvRef = useRef<string | null>(null);
  // Hẹn giờ tự huỷ cho từng cuộc gọi đi chưa ai bắt máy.
  const ringTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const clearRingTimer = (to: string) => {
    const timer = ringTimersRef.current.get(to);
    if (timer) clearTimeout(timer);
    ringTimersRef.current.delete(to);
  };

  /**
   * Bật micro/camera. Thất bại (từ chối quyền, không có thiết bị, trang không phải HTTPS)
   * thì tự báo cho người dùng và trả về null, để mọi nơi gọi callUser/acceptCall
   * không phải tự bắt lỗi và không còn cuộc gọi nào hỏng trong im lặng.
   */
  const getMedia = async (type: 'audio' | 'video'): Promise<MediaStream | null> => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: type === 'video',
      });
      localStreamRef.current = stream;
      setLocalStream(stream);
      return stream;
    } catch (err) {
      console.error('[call] Không bật được micro/camera', err);
      showToast(mediaErrorMessage(err, type), 'error');
      return null;
    }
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
    ringTimersRef.current.forEach(timer => clearTimeout(timer));
    ringTimersRef.current.clear();
    setRemoteStreams([]);
  };

  /** Kết thúc hẳn cuộc gọi phía mình: rời phòng gọi trên server, tắt camera/micro. */
  const finishCall = () => {
    if (callConvRef.current) socket?.emit('leave-call-room', callConvRef.current);
    callConvRef.current = null;
    stopAllStreams();
    setActiveCall(null);
  };

  // Kết nối realtime mất hẳn (bị đăng xuất, mật khẩu vừa đổi nên socket bị thay hoặc bị server
  // ngắt): server đã đưa mình ra khỏi phòng gọi và báo cho bên kia, nên phía mình cũng phải dọn —
  // nếu không cửa sổ gọi treo và camera/micro vẫn bật, kể cả khi đã về trang đăng nhập.
  useEffect(() => {
    if (!socket) return;
    const dropCall = () => {
      callConvRef.current = null;
      stopAllStreams();
      setActiveCall(null);
      setIncomingCall(null);
    };
    const onDisconnect = (reason: string) => { if (reason === 'io server disconnect') dropCall(); };
    socket.on('disconnect', onDisconnect);
    return () => {
      socket.off('disconnect', onDisconnect);
      dropCall();
    };
  }, [socket]);

  // Hộp thoại cuộc gọi đến tự đóng khi hết thời gian đổ chuông (server cũng thôi nhận lúc đó)
  useEffect(() => {
    if (!incomingCall) return;
    const timer = setTimeout(
      () => setIncomingCall(prev => (prev === incomingCall ? null : prev)),
      RING_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [incomingCall]);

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
      clearRingTimer(from);
      socket.emit('join-call-room', convId);
      createPeer(from, true, stream);
    });

    socket.on('call-declined', ({ from }: { from?: string } = {}) => {
      if (!from || !outgoingRef.current.has(from)) return;
      outgoingRef.current.delete(from);
      clearRingTimer(from);
      if (outgoingRef.current.size === 0 && peersRef.current.size === 0) finishCall();
    });

    socket.on('call-ended', ({ from, reason }: { from: string; reason?: string }) => {
      // Người gọi huỷ khi máy mình còn đang đổ chuông → đóng hộp thoại cuộc gọi đến
      setIncomingCall(prev => (prev?.from === from ? null : prev));
      // Bỏ qua nếu người này không thuộc cuộc gọi hiện tại của mình. Ngoại lệ: mình vừa
      // bắt máy, chưa kịp nối với ai (chưa có peer) thì người gọi cúp — vẫn phải kết thúc.
      const inMyCall = peersRef.current.has(from) || outgoingRef.current.has(from);
      const waitingAlone = peersRef.current.size === 0 && outgoingRef.current.size === 0;
      if (!inMyCall && !waitingAlone) return;
      // Server báo mình bắt máy quá muộn: cuộc gọi đã hết thời gian đổ chuông
      if (reason === 'expired' && callConvRef.current) {
        showToast('Cuộc gọi đã kết thúc trước khi bạn bắt máy', 'error');
      }
      // Server từ chối cuộc gọi mình vừa bấm (vd. người kia không còn ở trong gia đình)
      if (reason === 'unavailable' && outgoingRef.current.has(from)) {
        showToast('Không gọi được người này', 'error');
      }
      outgoingRef.current.delete(from);
      clearRingTimer(from);
      peersRef.current.get(from)?.destroy();
      peersRef.current.delete(from);
      setRemoteStreams(prev => prev.filter(r => r.userId !== from));
      // Không còn ai trong cuộc gọi → rời phòng trên server, tránh bị coi là vẫn đang gọi
      if (peersRef.current.size === 0 && outgoingRef.current.size === 0) finishCall();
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- createPeer, finishCall… chỉ đọc socket, activeCall và các ref
  }, [socket, activeCall]);

  const callUser = async (to: string, convId: string, type: 'audio' | 'video') => {
    const stream = await getMedia(type);
    if (!stream) return;   // getMedia đã báo lỗi; chưa gửi gì cho người kia
    setActiveCall({ convId, type });
    callConvRef.current = convId;
    outgoingRef.current.set(to, convId);
    socket?.emit('call-user', { to, convId, type });
    localStreamRef.current = stream;

    // Không ai bắt máy → tự huỷ, để hai bên không treo ở trạng thái "đang gọi"
    clearRingTimer(to);
    ringTimersRef.current.set(to, setTimeout(() => {
      ringTimersRef.current.delete(to);
      if (outgoingRef.current.get(to) !== convId) return;   // đã bắt máy hoặc đã từ chối
      outgoingRef.current.delete(to);
      socket?.emit('call-ended', { to, convId });
      showToast('Không có ai bắt máy', 'error');
      if (peersRef.current.size === 0 && outgoingRef.current.size === 0) finishCall();
    }, RING_TIMEOUT_MS));
  };

  const acceptCall = async () => {
    if (!incomingCall) return;
    const stream = await getMedia(incomingCall.type);
    // Giữ nguyên hộp thoại cuộc gọi đến để người dùng cấp quyền rồi bắt máy lại, hoặc từ chối
    if (!stream) return;
    setActiveCall({ convId: incomingCall.convId, type: incomingCall.type });
    callConvRef.current = incomingCall.convId;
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
    callConvRef.current = activeCall.convId;
    finishCall();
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
