/** The gold Host crown, shared by room pawns and explanatory comics. */

export function HostMark({ y }: { y: number }) {
  return (
    <g
      transform={`translate(18 ${y})`}
      fill="none"
      stroke="#705025"
      strokeWidth={1}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m1.2 6.3-1.2-3.7q-.2-.7.5-.4L3 3.6l2.4-2.5q.6-.7 1.2 0L9 3.6l2.5-1.4q.7-.3.5.4l-1.2 3.7q-.2.9-1.2.9H2.4q-1 0-1.2-.9Z"
        fill="#f7d861" />
      <path d="M2.1 6.5h7.8" stroke="#b58a2f" strokeWidth={1} />
    </g>
  );
}
