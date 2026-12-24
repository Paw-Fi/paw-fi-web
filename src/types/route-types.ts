import '@tanstack/react-router'

// Extend the RouteNamespace interface to include our custom routes
declare module '@tanstack/react-router' {
  interface RegisteredRoutes {
    '/': {
      parentRoute: RegisteredRoutes['/']
    }
    '/learning': {
      parentRoute: RegisteredRoutes['/']
    }
    '/learning/your-2025-guide-to-investing': {
      parentRoute: RegisteredRoutes['/']
    }
    '/calculators': {
      parentRoute: RegisteredRoutes['/']
    }
    '/chat': {
      parentRoute: RegisteredRoutes['/']
    }
    '/intro': {
      parentRoute: RegisteredRoutes['/']
    }
    '/privacy-policy': {
      parentRoute: RegisteredRoutes['/']
    }
    '/terms-of-service': {
      parentRoute: RegisteredRoutes['/']
    }
    '/cookie-policy': {
      parentRoute: RegisteredRoutes['/']
    }
    '/profile': {
      parentRoute: RegisteredRoutes['/']
    }
    '/user-settings': {
      parentRoute: RegisteredRoutes['/']
    }
    '/register': {
      parentRoute: RegisteredRoutes['/']
    }
    '/login': {
      parentRoute: RegisteredRoutes['/']
    }
    '/pricing': {
      parentRoute: RegisteredRoutes['/']
    }
    '/dashboard': {
      parentRoute: RegisteredRoutes['/']
    }
    '/blogs/$blogId': {
      parentRoute: RegisteredRoutes['/']
    }
    '/resources': {
      parentRoute: RegisteredRoutes['/']
    }
    '/resources/$resourceId': {
      parentRoute: RegisteredRoutes['/']
    }
    '/author/import': {
      parentRoute: RegisteredRoutes['/']
    }
    '/author/course/$courseId': {
      parentRoute: RegisteredRoutes['/']
    }
    '/signup': {
      parentRoute: RegisteredRoutes['/']
    }
  }
}
