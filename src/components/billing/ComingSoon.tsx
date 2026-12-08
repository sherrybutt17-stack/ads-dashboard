/**
 * "Coming soon", beside a plan feature that isn't built yet.
 *
 * The plan page sold analytics connections and AI features that did not exist.
 * Until they do, they stay listed (they are what the plans will differ by)
 * but say plainly that they are not here yet: a buyer who pays for a feature
 * and then can't find it has been misled, whatever the small print said.
 */
export function ComingSoon() {
  return (
    <span
      className="badge badge-neutral ml-1.5 align-[1px] whitespace-nowrap"
      style={{ padding: "1px 7px", fontSize: "10.5px" }}
    >
      Coming soon
    </span>
  );
}
