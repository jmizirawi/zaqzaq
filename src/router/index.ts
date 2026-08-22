import { createRouter, createWebHistory } from 'vue-router';
import SearchView from '../views/SearchView.vue';
import CollectionsView from '../views/CollectionsView.vue';
import ChatView from '../views/ChatView.vue';

const router = createRouter({
    history: createWebHistory(),
    routes: [
        {
            path: '/',
            name: 'home',
            component: SearchView,
        },
        {
            path: '/library',
            name: 'library',
            component: CollectionsView,
        },
        {
            path: '/chat',
            name: 'chat',
            component: ChatView,
        },
    ],
});

export default router;
