import { createBrowserRouter } from 'react-router-dom';
import { ProtectedRoute, PublicOnlyRoute } from '../components/auth/ProtectedRoute';
import { AppShell } from '../components/layout/AppShell';
import { AdminPage } from '../pages/Admin/AdminPage';
import { LandingPage } from '../pages/Landing/LandingPage';
import { LoginPage } from '../pages/Login/LoginPage';
import { MatchPage } from '../pages/Match/MatchPage';
import { ProfilePage } from '../pages/Profile/ProfilePage';
import { RoutePlaceholder } from '../pages/RoutePlaceholder';
import { SignupPage } from '../pages/Signup/SignupPage';

export const routeConfig = [
  {
    path: '/',
    element: <AppShell />,
    children: [
      {
        index: true,
        element: <LandingPage />,
      },
      {
        path: 'login',
        element: (
          <PublicOnlyRoute>
            <LoginPage />
          </PublicOnlyRoute>
        ),
      },
      {
        path: 'signup',
        element: (
          <PublicOnlyRoute>
            <SignupPage />
          </PublicOnlyRoute>
        ),
      },
      {
        path: 'match/:matchId',
        element: <MatchPage />,
      },
      {
        path: 'profile',
        element: (
          <ProtectedRoute allowedRoles={['fan', 'admin']}>
            <ProfilePage />
          </ProtectedRoute>
        ),
      },
      {
        path: 'admin',
        element: (
          <ProtectedRoute allowedRoles={['admin']}>
            <AdminPage />
          </ProtectedRoute>
        ),
      },
      {
        path: '*',
        element: (
          <RoutePlaceholder
            eyebrow="404 — Not Found"
            title="Route Not Found"
            description="The requested page does not exist in Krikbuzz Live."
          />
        ),
      },
    ],
  },
];

export const router = createBrowserRouter(routeConfig);
