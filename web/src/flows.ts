/**
 * The ad-insertion flows of the demo. Each one is a publisher that carries
 * SCTE-35 one way, an ssai-server instance that reads it, and the output
 * namespace the viewer plays. Namespaces are written with '/', as the page
 * and the relay show them.
 */
export interface Flow {
  id: string;
  /** Tab label. */
  tab: string;
  title: string;
  /** Where the origin publishes the live stream with its SCTE-35. */
  input: string;
  /** What the ssai-server publishes, and the viewer plays. */
  output: string;
  /** How the cue travels to the ssai-server, for the diagram. */
  carriage: string;
  /** The tracks of the input, as the diagram lists them. */
  inputTracks: string[];
  /** What the origin node does, for the diagram. */
  origin: string;
  /** For the flow page: what is particular about this path. */
  how: string;
  /** SSAI (default): the ads come spliced into the output, and its ad creative
   * signaling track says what to report. SGAI: the output is the live stream,
   * that track also says where the ads are, and the viewer plays them itself. */
  mode?: 'ssai' | 'sgai';
}

export const FLOWS: Flow[] = [
  {
    id: 'sei', tab: '1 · SEI', title: '1 · SCTE-35 in H.264 (SEI) → SSAI',
    input: 'ads/live/sei', output: 'ads/live/ssaisei',
    origin: 'FFmpeg copies (-c copy) a video the encoder already marked: the SCTE-35 rides ' +
      'in an SEI, and the muxer does not know it is there',
    carriage: 'SEI in the frame', inputTracks: ['video + SEI', 'audio'],
    how: 'The encoder put the splice_info_section in an SEI on the IDR frame where each break ' +
      'starts, and FFmpeg publishes that video as it is. The ssai-server has to look into ' +
      'every video frame to find it, cuts at that frame (the cue is immediate: the frame is ' +
      'the splice point) and strips it before republishing. It also writes a signed record per break ' +
      'on the ad-creative track, right as the break starts: which ads are in the stream, when, and what ' +
      'the player has to report of each.',
  },
  {
    id: 'track', tab: '2 · TRACK', title: '2 · SCTE-35 track → SSAI',
    input: 'ads/live/track', output: 'ads/live/ssai',
    origin: 'FFmpeg copies (-c copy) a broadcast TS and moves its SCTE-35 PID to a track ' +
      'of its own',
    carriage: 'scte35 track', inputTracks: ['video', 'audio', 'scte35'],
    how: 'The feed arrives as an MPEG-TS with a SCTE-35 PID, as a playout sends it: the cues ' +
      'come about 5 s ahead, each twice. FFmpeg publishes every section byte for byte on its ' +
      'own catalog track (MSF event timeline, urn:scte:scte35:2022:bin), timed on the splice ' +
      'point. The ssai-server subscribes to that track: it knows when to cut without opening ' +
      'the video, and the output leaves the track out. In its place goes the ad-creative track, with a ' +
      'signed record per break, some 5 s ahead: which ads are in the stream, when, and what the player ' +
      'has to report of each.',
  },
  {
    id: 'sgai', tab: '3 · SGAI', title: '3 · SCTE-35 track → SGAI (ad creative signaling)',
    input: 'ads/live/track', output: 'ads/live/sgai', mode: 'sgai',
    origin: 'The same FFmpeg feed as flow 2: a broadcast TS whose SCTE-35 PID becomes a track',
    carriage: 'scte35 track', inputTracks: ['video', 'audio', 'scte35'],
    how: 'The sgai-server reads the scte35 track as in flow 2, but does not touch the media: it ' +
      'republishes the live stream and, for each break, writes a signed record on the ' +
      'ad-creative track (draft-riedl-moq-ad-creative-signaling, with the SVTA 2053 data ' +
      'model): the ads with their slots, where they are and what to track. The ad server publishes each ad as VOD and has the relay cache ' +
      'it whole; the player asks the relay for it from the start (a FETCH) when the live picture ' +
      'reaches the splice point.',
  },
];

export function flowById(id: string | null): Flow {
  return FLOWS.find((f) => f.id === id) ?? FLOWS[1]!;
}
