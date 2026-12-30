// Direct WebRTC signaling shared by chat and the standalone voice page.
const DirectCall = (() => {
  const config = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' }
    ]
  };

  function session({ peer, room, isCaller, chatId, userUID, callType, status, ready, ended, fail }) {
    const outgoing = room.collection(isCaller ? 'callerCandidates' : 'calleeCandidates');
    const incoming = room.collection(isCaller ? 'calleeCandidates' : 'callerCandidates');
    let active = true;
    let round = 0;
    let answered = false;
    let stopRoom, stopCandidates, deadline, finishGathering;
    let buffered = [];
    let received = 0;
    let gathered = 0;
    let pending = Promise.resolve();

    function show(text) {
      if (active && !status.onclick) status.textContent = text;
    }
    function report(error) {
      if (active) fail(error);
    }
    // Firestore callbacks may arrive while the previous description is being applied.
    function enqueue(action) {
      pending = pending.then(() => active && action()).catch(report);
    }

    function publish(candidate) {
      outgoing.add({...candidate, round}).catch(report);
    }
    peer.onicecandidate = ({candidate}) => {
      if (!active || !candidate?.candidate) return;
      gathered++;
      if (buffered) buffered.push(candidate.toJSON());
      else publish(candidate.toJSON());
    };

    async function localDescription(description) {
      buffered = [];
      gathered = 0;
      await peer.setLocalDescription(description);
      // Bundle the first addresses with the SDP. Late addresses still use Firestore.
      if (active && peer.iceGatheringState !== 'complete') {
        await new Promise(resolve => {
          const done = () => {
            clearTimeout(timer);
            peer.removeEventListener('icegatheringstatechange', check);
            finishGathering = null;
            resolve();
          };
          const check = () => { if (peer.iceGatheringState === 'complete') done(); };
          const timer = setTimeout(done, 1500);
          finishGathering = done;
          peer.addEventListener('icegatheringstatechange', check);
          check();
        });
      }
      if (!active) return;
      const {type, sdp} = peer.localDescription;
      return {type, sdp, round};
    }

    function flush(description) {
      // Do not write to the candidate subcollection before the parent exists.
      for (const item of buffered) {
        if (!description.sdp.includes('a=' + item.candidate)) publish(item);
      }
      buffered = null;
    }

    async function accept(description) {
      const current = round;
      stopCandidates?.();
      await peer.setRemoteDescription({type:description.type, sdp:description.sdp});
      if (!active) return;
      received = (description.sdp.match(/^a=candidate:/gm) || []).length;
      stopCandidates = incoming.onSnapshot(snapshot => {
        for (const change of snapshot.docChanges()) {
          if (!active || current !== round || change.type !== 'added') continue;
          const {round:fromRound = 0, ...candidate} = change.doc.data();
          if (fromRound !== current || !candidate.candidate) continue;
          peer.addIceCandidate(candidate).then(() => {
            if (current === round) received++;
          }).catch(error => console.warn('ICE candidate rejected', error.name));
        }
      }, report);
    }

    function timeout() {
      clearTimeout(deadline);
      if (!active || peer.connectionState === 'connected') return;
      deadline = setTimeout(() => {
        if (!active || peer.connectionState === 'connected') return;
        if (isCaller && !round && answered) return enqueue(retry);
        if (isCaller && !answered) return report(new Error('No response to the reconnection request.'));
        if (!gathered && !peer.localDescription?.sdp.includes('a=candidate:')) {
          return report(new Error('This browser found no local connection addresses.'));
        }
        if (!received) return report(new Error('No connection addresses received from the other device.'));
        report(new Error('Direct call failed. Try both devices on the same Wi-Fi.'));
      }, isCaller && !round ? 18000 : 35000);
    }

    async function retry() {
      if (round || !answered || peer.connectionState === 'connected') return;
      round = 1;
      answered = false;
      stopCandidates?.();
      show('Retrying direct connection…');
      timeout();
      const offer = await localDescription(await peer.createOffer({iceRestart:true}));
      if (!active) return;
      await room.update({offer});
      if (active) flush(offer);
    }

    peer.onconnectionstatechange = () => {
      if (!active) return;
      switch (peer.connectionState) {
        case 'connected':
          clearTimeout(deadline);
          show('Connected');
          break;
        case 'connecting':
          show(round ? 'Retrying direct connection…' : 'Connecting…');
          break;
        case 'disconnected':
          show('Reconnecting…');
          timeout();
          break;
        case 'failed':
          show('Retrying direct connection…');
          timeout();
          // Only the caller renegotiates, so both sides cannot start competing offers.
          if (isCaller && !round) enqueue(retry);
          break;
      }
    };

    async function answer(offer) {
      round = offer.round || 0;
      if (round) { show('Retrying direct connection…'); timeout(); }
      await accept(offer);
      if (!active) return;
      const reply = await localDescription(await peer.createAnswer());
      if (!active) return;
      await room.update({answer:reply});
      if (active) { flush(reply); timeout(); }
    }

    async function start() {
      if (isCaller) {
        const offer = await localDescription(await peer.createOffer());
        if (!active) return;
        await room.set({chatId, createdBy:userUID, type:callType, offer,
          createdAt:firebase.firestore.FieldValue.serverTimestamp()});
        if (!active) { await room.delete(); return; }
        ready();
        flush(offer);
        show('Waiting for answer…');
      } else {
        const data = (await room.get()).data();
        if (!active) return;
        if (!data?.offer || data.ended || data.answer || data.createdBy === userUID ||
            data.chatId !== chatId || data.type !== callType) throw new Error('Call unavailable.');
        ready();
        await answer(data.offer);
      }
      if (!active) return;
      stopRoom = room.onSnapshot(snapshot => {
        if (!active) return;
        const data = snapshot.data();
        if (!data || data.ended) return ended();
        enqueue(async () => {
          if (isCaller && !answered && data.answer && (data.answer.round || 0) === round) {
            show(round ? 'Retrying direct connection…' : 'Answer received. Connecting…');
            await accept(data.answer);
            answered = true;
            timeout();
          } else if (!isCaller && !round && data.offer?.round === 1) {
            await answer(data.offer);
          }
        });
      }, report);
    }

    function stop() {
      active = false;
      clearTimeout(deadline);
      finishGathering?.();
      stopRoom?.();
      stopCandidates?.();
      peer.onicecandidate = peer.onconnectionstatechange = null;
    }
    return {start, stop};
  }
  return {config, session};
})();
