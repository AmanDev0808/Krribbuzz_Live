import './ui.css';

export function Card({
  children,
  tone = 'default',
  padding = 'md',
  as: Component = 'section',
  className = '',
  ...props
}) {
  const classes = [
    'kb-card',
    `kb-card--${tone}`,
    `kb-card--pad-${padding}`,
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Component className={classes} {...props}>
      {children}
    </Component>
  );
}
