import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import './layout.css';

export function AppShell() {
  const { user, isAuthenticated, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    function onKeyDown(e) {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileMenuOpen]);

  function handleLogout() {
    setMobileMenuOpen(false);
    logout();
    navigate('/login', { replace: true });
  }

  return (
    <div className="kb-shell">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      <header className="kb-header">
        <div className="kb-container kb-header__inner">
          <NavLink to="/" className="kb-brand" aria-label="Krikbuzz Live home">
            <span className="kb-brand__mark" aria-hidden="true" />
            <span className="kb-brand__text">KRIKBUZZ LIVE</span>
          </NavLink>

          <button
            type="button"
            className="kb-menu-toggle"
            aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileMenuOpen}
            aria-controls="primary-navigation"
            onClick={() => setMobileMenuOpen((open) => !open)}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              {mobileMenuOpen ? (
                <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
              ) : (
                <path d="M4 7h16M4 12h16M4 17h16" strokeLinecap="round" />
              )}
            </svg>
          </button>

          <nav
            id="primary-navigation"
            className={['kb-nav', mobileMenuOpen ? 'kb-nav--open' : ''].filter(Boolean).join(' ')}
            aria-label="Primary navigation"
          >
            <NavLink
              to="/"
              end
              className={({ isActive }) =>
                ['kb-nav__link', isActive ? 'kb-nav__link--active' : ''].filter(Boolean).join(' ')
              }
            >
              Home
            </NavLink>

            {isAuthenticated ? (
              <>
                <NavLink
                  to="/match/demo"
                  className={({ isActive }) =>
                    ['kb-nav__link', isActive ? 'kb-nav__link--active' : '']
                      .filter(Boolean)
                      .join(' ')
                  }
                >
                  Match Room
                </NavLink>

                <NavLink
                  to="/profile"
                  className={({ isActive }) =>
                    ['kb-nav__link', isActive ? 'kb-nav__link--active' : '']
                      .filter(Boolean)
                      .join(' ')
                  }
                >
                  {user?.name ? `${user.name}` : 'Profile'}
                </NavLink>

                {user?.role === 'admin' ? (
                  <NavLink
                    to="/admin"
                    className={({ isActive }) =>
                      ['kb-nav__link', isActive ? 'kb-nav__link--active' : '']
                        .filter(Boolean)
                        .join(' ')
                    }
                  >
                    Admin
                  </NavLink>
                ) : null}

                <button
                  type="button"
                  onClick={handleLogout}
                  className="kb-nav__link kb-nav__button"
                >
                  Logout
                </button>
              </>
            ) : (
              <>
                <NavLink
                  to="/match/demo"
                  className={({ isActive }) =>
                    ['kb-nav__link', isActive ? 'kb-nav__link--active' : '']
                      .filter(Boolean)
                      .join(' ')
                  }
                >
                  Match Room
                </NavLink>

                <NavLink
                  to="/login"
                  className={({ isActive }) =>
                    ['kb-nav__link', isActive ? 'kb-nav__link--active' : '']
                      .filter(Boolean)
                      .join(' ')
                  }
                >
                  Login
                </NavLink>

                <NavLink
                  to="/signup"
                  className={({ isActive }) =>
                    ['kb-nav__link', isActive ? 'kb-nav__link--active' : '']
                      .filter(Boolean)
                      .join(' ')
                  }
                >
                  Sign Up
                </NavLink>
              </>
            )}
          </nav>
        </div>
      </header>

      <main id="main-content" className="kb-main">
        <div className="kb-container">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
