import type { ReactNode } from 'react';

/** Titled block in the inspector. */
export function InspSection({ title, icon, children, aside }: { title: string; icon?: ReactNode; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="insp-section">
      <div className="insp-section-head">
        <span className="insp-section-title">
          {icon}
          {title}
        </span>
        {aside}
      </div>
      {children}
    </section>
  );
}
